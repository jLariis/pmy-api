import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { PackageDeletionLog } from 'src/entities/package-deletion-log.entity';
import { AuditService } from 'src/audit/audit.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { AuditAction, AuditModule, AuditResult, AuditSeverity } from 'src/common/enums/audit.enum';
import { dependenciesFor, depKey, MIN_REASON, PackageType } from './package-deletion.rules';
import { DELETION_NOTICE_TYPE } from './package-deletion.notify';
import {
  chunk,
  consolidatedBlockReason,
  consolidatedWarnings,
  ConsolidatedDeletionCounts,
  deletedLines,
  describeConsolidatedDeletion,
  keptLines,
  resolutionError,
  suggestDestination,
  type ActiveDevolution,
  type DevolutionDestination,
  type DevolutionResolution,
} from './consolidated-deletion.rules';

export interface DeletionActor {
  userId?: string;
  name?: string;
  role?: string;
}

/**
 * Qué se borra: el consolidado y TODAS sus guías (activas o dadas de baja). `extra*` son guías
 * activas de la familia (mismo número) que no apuntan a este id, cuando es el único activo.
 */
export interface ConsolidatedScope {
  consolidatedId: string;
  extraShipmentIds?: string[];
  extraChargeShipmentIds?: string[];
}

/** Lo que verá quien pide, autoriza o purga. */
export interface ConsolidatedDeletionPreview {
  consolidatedId: string;
  consNumber: string;
  subsidiaryId: string | null;
  subsidiaryName: string | null;
  date: string | null;
  counts: ConsolidatedDeletionCounts;
  blocked: string | null;
  warnings: string[];
  deleted: string[];
  kept: string[];
  /** Devoluciones activas: hay que moverlas (a donde vive hoy la guía) o borrarlas antes. */
  devolutions: ActiveDevolution[];
}

interface Inspection {
  preview: ConsolidatedDeletionPreview;
  shipmentIds: string[];
  chargeShipmentIds: string[];
  chargeIds: string[];
  snapshot: Record<string, unknown[]>;
}

const num = (v: unknown) => Number(v ?? 0) || 0;
/** Las tablas con guion (`for-pick-up`) van entre backticks. */
const t = (table: string) => `\`${table}\``;
const TYPES: PackageType[] = ['shipment', 'charge_shipment'];
const MAX_PURGE = 50;
/** Tablas que el resumen nombra aparte (el resto cuenta como "otros"). */
const NAMED = new Set(['shipment_status', 'inventory_shipment', 'inventory_charge_shipments', 'package_dispatch_history', 'income', 'devolution']);

/**
 * Borrado DEFINITIVO de consolidados (autorización de "Eliminar consolidado" y purga de los dados
 * de baja): respalda todas las filas en `package_deletion_log` (packageType = 'consolidated') y
 * las borra en UNA transacción. Los ingresos se anulan, no se borran.
 */
@Injectable()
export class ConsolidatedDeletionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly notifier: NotificationsService,
  ) {}

  // ───────────────────────── Vista previa ─────────────────────────

  async preview(scope: ConsolidatedScope, manager?: EntityManager): Promise<ConsolidatedDeletionPreview> {
    return (await this.inspect(manager ?? this.dataSource.manager, scope)).preview;
  }

  private async rowsIn(m: EntityManager, table: string, col: string, ids: string[], where?: string): Promise<any[]> {
    const out: any[] = [];
    for (const part of chunk(ids)) {
      out.push(...(await m.query(`SELECT * FROM ${t(table)} WHERE ${col} IN (?)${where ? ` AND ${where}` : ''}`, [part])));
    }
    return out;
  }

  private async inspect(m: EntityManager, scope: ConsolidatedScope, lock = false): Promise<Inspection> {
    const [cons] = await m.query(`SELECT * FROM consolidated WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [scope.consolidatedId]);
    if (!cons) throw new NotFoundException('El consolidado ya no existe (quizá se borró en otra pestaña).');
    const [sub] = cons.subsidiaryId ? await m.query('SELECT name FROM subsidiary WHERE id = ?', [cons.subsidiaryId]) : [];

    const byCons = async (table: string, extra: string[] = []) => {
      const rows: any[] = await m.query(`SELECT * FROM ${table} WHERE consolidatedId = ?`, [cons.id]);
      const seen = new Set(rows.map((r) => r.id));
      const more = (await this.rowsIn(m, table, 'id', extra.filter((id) => !seen.has(id))));
      return [...rows, ...more];
    };
    const shipments = await byCons('shipment', scope.extraShipmentIds);
    const chargeShipments = await byCons('charge_shipment', scope.extraChargeShipmentIds);
    const ids: Record<PackageType, string[]> = { shipment: shipments.map((r) => r.id), charge_shipment: chargeShipments.map((r) => r.id) };

    const snapshot: Record<string, unknown[]> = { consolidated: [cons], shipment: shipments, charge_shipment: chargeShipments };
    const counts: ConsolidatedDeletionCounts = {
      shipments: shipments.length, chargeShipments: chargeShipments.length, charges: 0, events: 0, inventories: 0,
      dispatched: 0, incomes: 0, annulledAmount: 0, activeDevolutions: 0, others: 0,
    };
    const activeDevolutionIds = new Set<string>();
    const dispatchedIds = new Set<string>();
    let annulled = 0;

    for (const type of TYPES) {
      if (!ids[type].length) continue;
      for (const d of dependenciesFor(type)) {
        const rows = await this.rowsIn(m, d.table, d.col, ids[type], d.where);
        if (!rows.length) continue;
        const key = `${depKey(d)}:${type}`;
        if (d.action === 'block') {
          rows.forEach((r) => activeDevolutionIds.add(r.id));
          continue;
        }
        snapshot[key] = rows;
        if (d.table === 'shipment_status') counts.events += rows.length;
        else if (d.table.startsWith('inventory_')) counts.inventories += rows.length;
        else if (d.table === 'package_dispatch_history') rows.forEach((r) => dispatchedIds.add(r[d.col]));
        else if (d.table === 'income') {
          counts.incomes += rows.length;
          annulled += rows.reduce((s, r) => s + num(r.cost), 0);
        }
        if (!NAMED.has(d.table)) counts.others += rows.length;
      }
    }

    // Devoluciones colgadas del consolidado (no solo de sus guías).
    for (const r of await m.query('SELECT * FROM devolution WHERE consolidatedId = ? AND undoneAt IS NULL', [cons.id])) activeDevolutionIds.add(r.id);
    const undoneByCons: any[] = await m.query('SELECT * FROM devolution WHERE consolidatedId = ? AND undoneAt IS NOT NULL', [cons.id]);
    if (undoneByCons.length) snapshot['devolution:cons'] = undoneByCons;

    // Cargas: solo las que ninguna otra guía de carga sigue usando.
    const chargeRefs = [...new Set(chargeShipments.map((r) => r.chargeId).filter(Boolean))] as string[];
    const stillUsed = new Set<string>();
    for (const part of chunk(chargeRefs)) {
      const rows: any[] = await m.query(
        `SELECT DISTINCT chargeId FROM charge_shipment WHERE chargeId IN (?)${ids.charge_shipment.length ? ' AND id NOT IN (?)' : ''}`,
        ids.charge_shipment.length ? [part, ids.charge_shipment] : [part],
      );
      rows.forEach((r) => stillUsed.add(r.chargeId));
    }
    const chargeIds = chargeRefs.filter((id) => !stillUsed.has(id));
    if (chargeIds.length) {
      snapshot.charge = await this.rowsIn(m, 'charge', 'id', chargeIds);
      const chargeIncomes = await this.rowsIn(m, 'income', 'chargeId', chargeIds, 'active = 1');
      if (chargeIncomes.length) snapshot['income:annul:charge'] = chargeIncomes;
      counts.incomes += chargeIncomes.length;
      annulled += chargeIncomes.reduce((s, r) => s + num(r.cost), 0);
    }
    counts.charges = chargeIds.length;

    const alerts: any[] = await m.query(
      `SELECT * FROM ops_alert WHERE consolidatedId = ?${chargeIds.length ? ' OR chargeId IN (?)' : ''}`,
      chargeIds.length ? [cons.id, chargeIds] : [cons.id],
    );
    if (alerts.length) {
      snapshot.ops_alert = alerts;
      counts.others += alerts.length;
    }

    counts.dispatched = dispatchedIds.size;
    counts.activeDevolutions = activeDevolutionIds.size;
    const devolutions = await this.activeDevolutions(m, cons, [...activeDevolutionIds], ids);
    counts.annulledAmount = Math.round(annulled * 100) / 100;

    return {
      preview: {
        consolidatedId: cons.id,
        consNumber: String(cons.consNumber ?? '').trim(),
        subsidiaryId: cons.subsidiaryId ?? null,
        subsidiaryName: sub?.name ?? null,
        date: cons.date ? new Date(cons.date).toISOString().slice(0, 10) : null,
        counts,
        blocked: consolidatedBlockReason(counts),
        warnings: consolidatedWarnings(counts),
        deleted: deletedLines(counts),
        kept: keptLines(counts),
        devolutions,
      },
      shipmentIds: ids.shipment,
      chargeShipmentIds: ids.charge_shipment,
      chargeIds,
      snapshot,
    };
  }

  /** Devoluciones activas con los consolidados activos donde vive hoy su guía (sin contar lo que se borra). */
  private async activeDevolutions(m: EntityManager, cons: any, devIds: string[], deleting: Record<PackageType, string[]>): Promise<ActiveDevolution[]> {
    if (!devIds.length) return [];
    const devs: any[] = await this.rowsIn(m, 'devolution', 'id', devIds);
    const tracks = [...new Set(devs.map((d) => String(d.trackingNumber ?? '').trim()).filter(Boolean))];
    const dests: (DevolutionDestination & { trackingNumber: string })[] = [];
    for (const kind of TYPES) {
      const skip = new Set(deleting[kind]);
      for (const part of chunk(tracks)) {
        const rows: any[] = await m.query(
          `SELECT p.id AS packageId, TRIM(p.trackingNumber) AS trackingNumber, c.id AS consolidatedId, c.consNumber, c.date, c.subsidiaryId
             FROM ${kind} p JOIN consolidated c ON c.id = p.consolidatedId AND c.active = 1
            WHERE p.active = 1 AND TRIM(p.trackingNumber) IN (?) AND c.id <> ?`,
          [part, cons.id],
        );
        for (const r of rows) {
          if (skip.has(r.packageId)) continue;
          dests.push({
            kind, packageId: r.packageId, trackingNumber: r.trackingNumber, consolidatedId: r.consolidatedId,
            consNumber: String(r.consNumber ?? '').trim(), date: r.date ? new Date(r.date).toISOString().slice(0, 10) : null, subsidiaryId: r.subsidiaryId ?? null,
          });
        }
      }
    }
    return devs
      .map((d) => {
        const tn = String(d.trackingNumber ?? '').trim();
        const seen = new Set<string>();
        const options = dests
          .filter((o) => o.trackingNumber === tn && !seen.has(o.consolidatedId) && seen.add(o.consolidatedId))
          .map(({ trackingNumber: _t, ...o }) => o);
        return {
          id: d.id,
          trackingNumber: tn,
          date: d.date ? new Date(d.date).toISOString().slice(0, 10) : null,
          reason: d.reason ?? null,
          options,
          suggested: suggestDestination(String(cons.consNumber ?? ''), options),
        };
      })
      .sort((a, b) => a.trackingNumber.localeCompare(b.trackingNumber));
  }

  /** Mueve o borra las devoluciones activas según lo elegido (antes de borrar las guías). */
  private async applyDevolutions(m: EntityManager, x: Inspection, resolutions: Record<string, DevolutionResolution>) {
    const moved: unknown[] = [];
    const deleted: unknown[] = [];
    for (const d of x.preview.devolutions) {
      const r = resolutions[d.id];
      const [before] = await m.query('SELECT * FROM devolution WHERE id = ?', [d.id]);
      if (r.action === 'delete') {
        deleted.push(before);
        await m.query('DELETE FROM devolution WHERE id = ?', [d.id]);
        continue;
      }
      const o = d.options.find((z) => z.consolidatedId === r.consolidatedId)!;
      moved.push({ before, to: o });
      await m.query(
        'UPDATE devolution SET consolidatedId = ?, subsidiaryId = COALESCE(?, subsidiaryId), shipmentId = ?, chargeShipmentId = ? WHERE id = ?',
        [o.consolidatedId, o.subsidiaryId, o.kind === 'shipment' ? o.packageId : null, o.kind === 'charge_shipment' ? o.packageId : null, d.id],
      );
    }
    if (moved.length) x.snapshot['devolution:moved'] = moved;
    if (deleted.length) x.snapshot['devolution:deleted'] = deleted;
    return { moved: moved.length, deleted: deleted.length };
  }

  // ───────────────────────── Borrar ─────────────────────────

  /**
   * Borra dentro de la transacción `m` (la de la autorización o la de la purga).
   * Si algo bloquea o falla, lanza y la transacción no deja nada a medias.
   */
  async deleteInTransaction(
    m: EntityManager,
    scope: ConsolidatedScope,
    reason: string,
    actor: DeletionActor,
    resolutions: Record<string, DevolutionResolution> = {},
  ): Promise<PackageDeletionLog> {
    const x = await this.inspect(m, scope, true);
    const problem = resolutionError(x.preview.devolutions, resolutions);
    if (problem) throw new BadRequestException(problem);
    const devolutionsDone = await this.applyDevolutions(m, x, resolutions);
    const ids: Record<PackageType, string[]> = { shipment: x.shipmentIds, charge_shipment: x.chargeShipmentIds };
    const each = async (sql: (where: string) => string, list: string[], before: unknown[] = []) => {
      for (const part of chunk(list)) await m.query(sql('IN (?)'), [...before, part]);
    };

    // `shipment.paymentId` → payment sin cascada: se suelta antes de borrar los pagos.
    await each((w) => `UPDATE shipment SET paymentId = NULL WHERE paymentId IS NOT NULL AND id ${w}`, ids.shipment);
    for (const type of TYPES) {
      for (const d of dependenciesFor(type)) {
        if (d.action === 'block' || !x.snapshot[`${depKey(d)}:${type}`]) continue;
        const extra = d.where ? ` AND ${d.where}` : '';
        if (d.action === 'annul') {
          await each((w) => `UPDATE ${t(d.table)} SET active = 0, annulledAt = NOW(), annulledById = ? WHERE ${d.col} ${w}${extra}`, ids[type], [actor.userId ?? null]);
        } else {
          await each((w) => `DELETE FROM ${t(d.table)} WHERE ${d.col} ${w}${extra}`, ids[type]);
        }
      }
    }
    if (x.snapshot['devolution:cons']) await m.query('DELETE FROM devolution WHERE consolidatedId = ? AND undoneAt IS NOT NULL', [scope.consolidatedId]);
    if (x.chargeIds.length) {
      await each((w) => `UPDATE income SET active = 0, annulledAt = NOW(), annulledById = ? WHERE active = 1 AND chargeId ${w}`, x.chargeIds, [actor.userId ?? null]);
    }
    if (x.snapshot.ops_alert) await each((w) => `DELETE FROM ops_alert WHERE id ${w}`, (x.snapshot.ops_alert as any[]).map((r) => r.id));
    await each((w) => `DELETE FROM charge_shipment WHERE id ${w}`, ids.charge_shipment);
    await each((w) => `DELETE FROM shipment WHERE id ${w}`, ids.shipment);
    await each((w) => `DELETE FROM charge WHERE id ${w}`, x.chargeIds);
    await m.query('DELETE FROM consolidated WHERE id = ?', [scope.consolidatedId]);

    const p = x.preview;
    return m.save(
      m.create(PackageDeletionLog, {
        packageType: 'consolidated',
        packageId: p.consolidatedId,
        trackingNumber: p.consNumber,
        consolidatedId: p.consolidatedId,
        consNumber: p.consNumber,
        subsidiaryId: p.subsidiaryId,
        subsidiaryName: p.subsidiaryName,
        reason,
        deletedById: actor.userId ?? null,
        deletedByName: actor.name ?? null,
        summary: {
          counts: p.counts,
          dependencies: describeConsolidatedDeletion(p.counts),
          annulledAmount: p.counts.annulledAmount,
          date: p.date,
          devolutions: devolutionsDone,
        },
        snapshot: x.snapshot,
      }),
    );
  }

  /** Campana tras borrar: superadmins (con enlace al Historial) y admins de la sucursal. */
  async notifyDeleted(log: PackageDeletionLog, actor: DeletionActor) {
    const what = `${actor.name || 'Un superadmin'} eliminó el consolidado ${log.consNumber} · ${(log.summary as any)?.dependencies ?? ''} · Motivo: ${log.reason}`.slice(0, 1000);
    const title = `Se eliminó el consolidado ${log.consNumber}`;
    const actorRef = { id: actor.userId, name: actor.name };
    await this.notifier.emit({ type: DELETION_NOTICE_TYPE, audience: { role: 'superadmin' }, title, body: what, link: '/operaciones/eliminar-paquetes?view=history', entityId: log.id, actor: actorRef });
    if (log.subsidiaryId) {
      await this.notifier.emit({
        type: DELETION_NOTICE_TYPE,
        audience: { subsidiaryId: log.subsidiaryId, roles: ['admin', 'subadmin', 'owner'] },
        title, body: what, entityId: log.id, subsidiaryId: log.subsidiaryId, actor: actorRef,
      });
    }
  }

  // ───────────────────────── Dados de baja (purga) ─────────────────────────

  async inactiveCount(): Promise<{ count: number }> {
    const [r] = await this.dataSource.query('SELECT COUNT(*) AS n FROM consolidated WHERE active = 0');
    return { count: num(r?.n) };
  }

  /** Consolidados con `active = 0` que siguen en la base, con lo que pasaría al purgarlos. */
  async inactive() {
    const rows: any[] = await this.dataSource.query(
      `SELECT c.id,
              (SELECT a.resolvedAt FROM approval_request a WHERE a.targetId = c.id AND a.type = 'delete_consolidado' AND a.status = 'aprobado' ORDER BY a.resolvedAt DESC LIMIT 1) AS removedAt,
              (SELECT a.approverName FROM approval_request a WHERE a.targetId = c.id AND a.type = 'delete_consolidado' AND a.status = 'aprobado' ORDER BY a.resolvedAt DESC LIMIT 1) AS removedBy
         FROM consolidated c WHERE c.active = 0 ORDER BY c.date DESC LIMIT 200`,
    );
    const out: (ConsolidatedDeletionPreview & { removedAt: Date | null; removedBy: string | null })[] = [];
    for (const r of rows) {
      out.push({ ...(await this.preview({ consolidatedId: r.id })), removedAt: r.removedAt ?? null, removedBy: r.removedBy ?? null });
    }
    return out;
  }

  /** Purga: cada consolidado en su propia transacción; si uno falla, los demás siguen. */
  async purge(input: { ids: string[]; reason: string; devolutions?: Record<string, DevolutionResolution> }, actor: DeletionActor) {
    const reason = String(input?.reason ?? '').trim();
    if (reason.length < MIN_REASON) throw new BadRequestException(`Escribe el motivo (mínimo ${MIN_REASON} caracteres).`);
    const ids = [...new Set((input?.ids ?? []).filter(Boolean))];
    if (!ids.length) throw new BadRequestException('Elige al menos un consolidado.');
    if (ids.length > MAX_PURGE) throw new BadRequestException(`Máximo ${MAX_PURGE} consolidados por vez.`);

    const results: any[] = [];
    for (const id of ids) {
      try {
        const log = await this.dataSource.transaction(async (m) => {
          const [c] = await m.query('SELECT active FROM consolidated WHERE id = ?', [id]);
          if (c && Number(c.active) === 1) throw new BadRequestException('Este consolidado está activo: se elimina con una solicitud, no con la purga.');
          return this.deleteInTransaction(m, { consolidatedId: id }, reason, actor, input?.devolutions ?? {});
        });
        results.push({ id, consNumber: log.consNumber, ok: true, logId: log.id, summary: log.summary });
        this.auditDeleted(actor, log, AuditResult.SUCCESS);
        await this.notifyDeleted(log, actor);
      } catch (err: any) {
        const message = String(err?.response?.message ?? err?.message ?? 'Error desconocido');
        results.push({ id, ok: false, error: message });
        this.auditFailed(actor, id, message, reason);
      }
    }
    return { deleted: results.filter((r) => r.ok).length, total: results.length, results };
  }

  private auditDeleted(actor: DeletionActor, log: PackageDeletionLog, result: AuditResult) {
    try {
      this.audit.log({
        userId: actor.userId,
        userName: actor.name,
        role: actor.role,
        module: AuditModule.CONSOLIDADOS,
        action: AuditAction.DELETE,
        result,
        severity: AuditSeverity.WARNING,
        entityName: 'Consolidado',
        entityId: log.consolidatedId ?? undefined,
        subsidiaryId: log.subsidiaryId ?? undefined,
        description: `Purgó el consolidado ${log.consNumber} (dado de baja): ${(log.summary as any)?.dependencies ?? ''}. Motivo: ${log.reason}`.slice(0, 500),
        afterState: log.summary,
        metadata: { packageDeletionLogId: log.id, consNumber: log.consNumber },
      });
    } catch {
      /* la bitácora general nunca bloquea */
    }
  }

  private auditFailed(actor: DeletionActor, id: string, message: string, reason: string) {
    try {
      this.audit.log({
        userId: actor.userId,
        userName: actor.name,
        role: actor.role,
        module: AuditModule.CONSOLIDADOS,
        action: AuditAction.DELETE,
        result: AuditResult.ERROR,
        severity: AuditSeverity.WARNING,
        entityName: 'Consolidado',
        entityId: id,
        description: `No se pudo purgar el consolidado ${id}: ${message}. Motivo: ${reason}`.slice(0, 500),
        errorMessage: message.slice(0, 500),
      });
    } catch {
      /* la bitácora general nunca bloquea */
    }
  }
}
