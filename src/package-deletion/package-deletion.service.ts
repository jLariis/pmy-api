import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { PackageDeletionLog } from 'src/entities/package-deletion-log.entity';
import { AuditService } from 'src/audit/audit.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { bySubsidiary, DELETION_NOTICE_TYPE, noticeFor, type DeletedItem } from './package-deletion.notify';
import { AuditAction, AuditModule, AuditResult, AuditSeverity } from 'src/common/enums/audit.enum';
import {
  blockReason,
  dependenciesFor,
  depKey,
  describeDependencies,
  MIN_REASON,
  PackageType,
  parseTrackingNumbers,
} from './package-deletion.rules';

export interface DeletionActor {
  userId?: string;
  name?: string;
  role?: string;
}

const TYPES: PackageType[] = ['shipment', 'charge_shipment'];
const MAX_TRACKINGS = 500;
/** Movimientos que se muestran en la ficha de cada guía. */
const RECENT_EVENTS = 3;
const num = (v: unknown) => Number(v ?? 0) || 0;
const bool = (v: unknown) => v === true || v === 1 || v === '1' || (Buffer.isBuffer(v) && v[0] === 1);
/** Las tablas con guion (`for-pick-up`) van entre backticks. */
const t = (table: string) => `\`${table}\``;

/**
 * "Eliminar paquetes" (superadmin): busca paquetes / guías de carga por guía con todo lo que
 * depende de ellos y los elimina en una transacción por registro, respaldando cada fila borrada
 * en `package_deletion_log`. El ingreso del paquete se anula (no se borra).
 */
@Injectable()
export class PackageDeletionService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(PackageDeletionLog) private readonly logRepo: Repository<PackageDeletionLog>,
    private readonly audit: AuditService,
    private readonly notifier: NotificationsService,
  ) {}

  // ───────────────────────── Vista previa ─────────────────────────

  async preview(input: { trackingNumbers: string | string[]; type?: PackageType | 'all'; subsidiaryId?: string | null }) {
    const trackings = parseTrackingNumbers(input.trackingNumbers);
    if (!trackings.length) throw new BadRequestException('Pega al menos una guía.');
    if (trackings.length > MAX_TRACKINGS) throw new BadRequestException(`Máximo ${MAX_TRACKINGS} guías por búsqueda.`);
    const types = input.type && input.type !== 'all' ? [input.type] : TYPES;
    const q = this.dataSource.manager;

    const rows: any[] = [];
    for (const type of types) {
      const params: unknown[] = [trackings];
      let extra = '';
      if (input.subsidiaryId) {
        extra = ' AND p.subsidiaryId = ?';
        params.push(input.subsidiaryId);
      }
      const found: any[] = await q.query(
        `SELECT p.id, TRIM(p.trackingNumber) AS trackingNumber, p.status, p.active, p.createdAt, p.consolidatedId,
                COALESCE(c.consNumber, p.consNumber) AS consNumber, p.subsidiaryId, s.name AS subsidiaryName
           FROM ${t(type)} p
           LEFT JOIN consolidated c ON c.id = p.consolidatedId
           LEFT JOIN subsidiary s ON s.id = p.subsidiaryId
          WHERE TRIM(p.trackingNumber) IN (?)${extra}
          ORDER BY p.trackingNumber, p.createdAt`,
        params,
      );
      if (!found.length) continue;
      const ids = found.map((r) => r.id);
      const counts = await this.countDependencies(q, type, ids);
      const details = await this.details(q, type, ids);
      for (const r of found) {
        const c = counts.get(r.id) ?? {};
        rows.push({
          id: r.id,
          type,
          trackingNumber: r.trackingNumber,
          status: r.status ?? null,
          active: bool(r.active),
          createdAt: r.createdAt,
          consolidatedId: r.consolidatedId ?? null,
          consNumber: r.consNumber ? String(r.consNumber).trim() : null,
          subsidiaryId: r.subsidiaryId ?? null,
          subsidiaryName: r.subsidiaryName ?? null,
          counts: c,
          dependencies: describeDependencies(type, c),
          blockedReason: blockReason(c),
          details: details.get(r.id) ?? {},
        });
      }
    }

    const foundSet = new Set(rows.map((r) => r.trackingNumber));
    const byTracking = new Map<string, number>();
    for (const r of rows) byTracking.set(r.trackingNumber, (byTracking.get(r.trackingNumber) ?? 0) + 1);
    return {
      searched: trackings.length,
      rows,
      notFound: trackings.filter((tn) => !foundSet.has(tn)),
      duplicated: [...byTracking].filter(([, n]) => n > 1).map(([tn, n]) => ({ trackingNumber: tn, count: n })),
    };
  }

  /** Conteo por dependencia: Map<idPaquete, { 'tabla:acción': n }>. */
  private async countDependencies(q: EntityManager, type: PackageType, ids: string[]) {
    const out = new Map<string, Record<string, number>>();
    for (const d of dependenciesFor(type)) {
      const rows: any[] = await q.query(
        `SELECT ${d.col} AS pid, COUNT(*) AS n FROM ${t(d.table)} WHERE ${d.col} IN (?)${d.where ? ` AND ${d.where}` : ''} GROUP BY ${d.col}`,
        [ids],
      );
      for (const r of rows) {
        const c = out.get(r.pid) ?? {};
        c[depKey(d)] = num(r.n);
        out.set(r.pid, c);
      }
    }
    return out;
  }

  /** Lo que se ve al expandir un registro: salidas, cierres, inventarios, ingreso, último evento, devolución. */
  private async details(q: EntityManager, type: PackageType, ids: string[]) {
    const col = type === 'shipment' ? 'shipmentId' : 'chargeShipmentId';
    const out = new Map<string, any>();
    const get = (id: string) => {
      if (!out.has(id)) out.set(id, {});
      return out.get(id);
    };

    for (const r of await q.query(
      `SELECT h.${col} AS pid, d.id, d.trackingNumber, d.routeDate, d.createdAt, d.status,
              (SELECT GROUP_CONCAT(u.name SEPARATOR ', ') FROM package_dispatch_drivers pdd JOIN driver u ON u.id = pdd.driverId WHERE pdd.dispatchId = d.id) AS drivers
         FROM package_dispatch_history h JOIN package_dispatch d ON d.id = h.dispatchId
        WHERE h.${col} IN (?) ORDER BY d.createdAt`,
      [ids],
    )) {
      (get(r.pid).dispatches ??= []).push({ id: r.id, trackingNumber: r.trackingNumber, routeDate: r.routeDate, createdAt: r.createdAt, status: r.status, drivers: r.drivers ?? null });
    }

    for (const r of await q.query(
      `SELECT p.${col} AS pid, rc.id, rc.closeDate FROM route_closure_package p JOIN route_closure rc ON rc.id = p.routeClosureId WHERE p.${col} IN (?)`,
      [ids],
    )) {
      (get(r.pid).closures ??= []).push({ id: r.id, closeDate: r.closeDate });
    }

    const invTable = type === 'shipment' ? 'inventory_shipment' : 'inventory_charge_shipments';
    for (const r of await q.query(
      `SELECT j.${col} AS pid, i.id, i.trackingNumber, i.inventoryDate FROM ${invTable} j JOIN inventory i ON i.id = j.inventoryId WHERE j.${col} IN (?)`,
      [ids],
    )) {
      (get(r.pid).inventories ??= []).push({ id: r.id, folio: r.trackingNumber, date: r.inventoryDate });
    }

    if (type === 'shipment') {
      for (const r of await q.query(
        'SELECT shipmentId AS pid, COUNT(*) AS n, SUM(cost) AS total, MAX(date) AS date FROM income WHERE active = 1 AND shipmentId IN (?) GROUP BY shipmentId',
        [ids],
      )) {
        get(r.pid).income = { count: num(r.n), total: num(r.total), date: r.date };
      }
    }

    for (const r of await q.query(
      `SELECT ${col} AS pid, status, exceptionCode, timestamp FROM shipment_status WHERE ${col} IN (?) ORDER BY timestamp DESC, createdAt DESC`,
      [ids],
    )) {
      const d = get(r.pid);
      const ev = { status: r.status, exceptionCode: r.exceptionCode ?? null, timestamp: r.timestamp };
      if (!d.lastEvent) d.lastEvent = ev;
      // La ficha muestra los últimos movimientos (ya vienen del más nuevo al más viejo).
      d.recentEvents ??= [];
      if (d.recentEvents.length < RECENT_EVENTS) d.recentEvents.push(ev);
    }

    for (const r of await q.query(
      `SELECT ${col} AS pid, id, date, reason FROM devolution WHERE undoneAt IS NULL AND ${col} IN (?)`,
      [ids],
    )) {
      (get(r.pid).devolutions ??= []).push({ id: r.id, date: r.date, reason: r.reason ?? null });
    }
    return out;
  }

  // ───────────────────────── Eliminar ─────────────────────────

  async execute(input: { items: { type: PackageType; id: string }[]; reason: string }, actor: DeletionActor) {
    const reason = String(input.reason ?? '').trim();
    if (reason.length < MIN_REASON) throw new BadRequestException(`Escribe el motivo (mínimo ${MIN_REASON} caracteres).`);
    const items = (input.items ?? []).filter((i) => TYPES.includes(i?.type) && i?.id);
    if (!items.length) throw new BadRequestException('Elige al menos un registro.');
    if (items.length > MAX_TRACKINGS) throw new BadRequestException(`Máximo ${MAX_TRACKINGS} registros por vez.`);

    const results: any[] = [];
    const deleted: DeletedItem[] = [];
    // Uno por uno: si uno falla, los demás siguen y su transacción no se mezcla.
    for (const item of items) {
      try {
        const { log, ...result } = await this.deleteOne(item.type, item.id, reason, actor);
        results.push({ ...result, ok: true });
        deleted.push({
          trackingNumber: log.trackingNumber,
          subsidiaryId: log.subsidiaryId ?? null,
          subsidiaryName: log.subsidiaryName ?? null,
          annulledAmount: num((log.summary as any)?.annulledAmount),
        });
      } catch (err: any) {
        const message = String(err?.response?.message ?? err?.message ?? 'Error desconocido');
        results.push({ id: item.id, type: item.type, trackingNumber: err?.trackingNumber ?? null, ok: false, error: message });
        this.auditFailure(actor, item, err, message, reason);
      }
    }
    await this.notifyDeleted(deleted, actor, reason);
    return { deleted: results.filter((r) => r.ok).length, total: results.length, results };
  }

  private async deleteOne(type: PackageType, id: string, reason: string, actor: DeletionActor) {
    const log = await this.dataSource.transaction(async (m) => {
      const [pkg] = await m.query(`SELECT * FROM ${t(type)} WHERE id = ? FOR UPDATE`, [id]);
      if (!pkg) throw new NotFoundException('Ya no existe (quizá se eliminó en otra pestaña).');
      const trackingNumber = String(pkg.trackingNumber ?? '').trim();

      try {
        const deps = dependenciesFor(type);
        const counts: Record<string, number> = {};
        const snapshot: Record<string, unknown[]> = {};
        for (const d of deps) {
          const rows: any[] = await m.query(
            `SELECT * FROM ${t(d.table)} WHERE ${d.col} = ?${d.where ? ` AND ${d.where}` : ''}`,
            [id],
          );
          counts[depKey(d)] = rows.length;
          if (d.action !== 'block' && rows.length) snapshot[depKey(d)] = rows;
        }
        const blocked = blockReason(counts);
        if (blocked) throw new BadRequestException(blocked);

        // `shipment.paymentId` → payment sin cascada: se suelta antes de borrar el pago.
        if (type === 'shipment' && pkg.paymentId) await m.query('UPDATE shipment SET paymentId = NULL WHERE id = ?', [id]);

        for (const d of deps) {
          if (d.action === 'block' || !counts[depKey(d)]) continue;
          const where = `${d.col} = ?${d.where ? ` AND ${d.where}` : ''}`;
          if (d.action === 'annul') {
            await m.query(`UPDATE ${t(d.table)} SET active = 0, annulledAt = NOW(), annulledById = ? WHERE ${where}`, [actor.userId ?? null, id]);
          } else {
            await m.query(`DELETE FROM ${t(d.table)} WHERE ${where}`, [id]);
          }
        }
        await m.query(`DELETE FROM ${t(type)} WHERE id = ?`, [id]);

        const [cons] = pkg.consolidatedId ? await m.query('SELECT consNumber FROM consolidated WHERE id = ?', [pkg.consolidatedId]) : [];
        const [sub] = pkg.subsidiaryId ? await m.query('SELECT name FROM subsidiary WHERE id = ?', [pkg.subsidiaryId]) : [];
        const incomes = (snapshot['income:annul'] ?? []) as any[];
        const summary = {
          counts: Object.fromEntries(Object.entries(counts).filter(([k, n]) => n > 0 && !k.endsWith(':block'))),
          dependencies: describeDependencies(type, counts),
          annulledAmount: Math.round(incomes.reduce((s, i) => s + num(i.cost), 0) * 100) / 100,
        };
        return m.save(
          m.create(PackageDeletionLog, {
            packageType: type,
            packageId: id,
            trackingNumber,
            consolidatedId: pkg.consolidatedId ?? null,
            consNumber: (cons?.consNumber ?? pkg.consNumber ?? null) && String(cons?.consNumber ?? pkg.consNumber).trim(),
            subsidiaryId: pkg.subsidiaryId ?? null,
            subsidiaryName: sub?.name ?? null,
            reason,
            deletedById: actor.userId ?? null,
            deletedByName: actor.name ?? null,
            summary,
            snapshot: { [type]: [pkg], ...snapshot },
          }),
        );
      } catch (err: any) {
        err.trackingNumber = trackingNumber;
        err.subsidiaryId = pkg.subsidiaryId ?? null;
        throw err;
      }
    });

    this.auditLog(actor, log);
    return { id, type, trackingNumber: log.trackingNumber, logId: log.id, summary: log.summary, log };
  }

  /** Intento fallido (bloqueada, ya no existía, error de BD): también queda en la auditoría. */
  private auditFailure(actor: DeletionActor, item: { type: PackageType; id: string }, err: any, message: string, reason: string) {
    try {
      const what = item.type === 'shipment' ? 'el paquete' : 'la guía de carga';
      this.audit.log({
        userId: actor.userId,
        userName: actor.name,
        role: actor.role,
        module: AuditModule.ENVIOS,
        action: AuditAction.DELETE,
        result: AuditResult.ERROR,
        severity: AuditSeverity.WARNING,
        entityName: item.type === 'shipment' ? 'Paquete' : 'Guía de carga',
        entityId: item.id,
        subsidiaryId: err?.subsidiaryId ?? undefined,
        description: `No se pudo eliminar ${what} ${err?.trackingNumber ?? item.id}: ${message}. Motivo: ${reason}`.slice(0, 500),
        errorMessage: message.slice(0, 500),
        metadata: { trackingNumber: err?.trackingNumber ?? null },
      });
    } catch {
      /* la bitácora general nunca bloquea */
    }
  }

  /**
   * Campana: una notificación a los superadmins con todo lo eliminado (con enlace al
   * Historial) y una por sucursal afectada a sus admins, solo con sus guías.
   */
  private async notifyDeleted(items: DeletedItem[], actor: DeletionActor, reason: string) {
    if (!items.length) return;
    const actorRef = { id: actor.userId, name: actor.name };
    const all = noticeFor(items, actor.name, reason);
    await this.notifier.emit({
      type: DELETION_NOTICE_TYPE,
      audience: { role: 'superadmin' },
      ...all,
      link: '/operaciones/eliminar-paquetes?view=history',
      actor: actorRef,
    });
    for (const group of bySubsidiary(items)) {
      await this.notifier.emit({
        type: DELETION_NOTICE_TYPE,
        audience: { subsidiaryId: group.subsidiaryId, roles: ['admin', 'subadmin', 'owner'] },
        ...noticeFor(group.items, actor.name, reason),
        subsidiaryId: group.subsidiaryId,
        actor: actorRef,
      });
    }
  }

  private auditLog(actor: DeletionActor, log: PackageDeletionLog) {
    try {
      this.audit.log({
        userId: actor.userId,
        userName: actor.name,
        role: actor.role,
        module: AuditModule.ENVIOS,
        action: AuditAction.DELETE,
        result: AuditResult.SUCCESS,
        severity: AuditSeverity.WARNING,
        entityName: log.packageType === 'shipment' ? 'Paquete' : 'Guía de carga',
        entityId: log.packageId,
        subsidiaryId: log.subsidiaryId ?? undefined,
        description: `Eliminó ${log.packageType === 'shipment' ? 'el paquete' : 'la guía de carga'} ${log.trackingNumber}${log.consNumber ? ` (consolidado ${log.consNumber})` : ''}. Motivo: ${log.reason}`.slice(0, 500),
        afterState: log.summary,
        metadata: { packageDeletionLogId: log.id, trackingNumber: log.trackingNumber },
      });
    } catch {
      /* la bitácora general nunca bloquea */
    }
  }

  // ───────────────────────── Historial ─────────────────────────

  async history(filters: { from?: string; to?: string; q?: string; type?: string; page?: number; limit?: number }) {
    const limit = Math.min(Math.max(Number(filters.limit) || 25, 1), 200);
    const page = Math.max(Number(filters.page) || 1, 1);
    const qb = this.logRepo
      .createQueryBuilder('l')
      .select([
        'l.id', 'l.packageType', 'l.packageId', 'l.trackingNumber', 'l.consolidatedId', 'l.consNumber',
        'l.subsidiaryId', 'l.subsidiaryName', 'l.reason', 'l.deletedById', 'l.deletedByName', 'l.summary', 'l.createdAt',
      ])
      .orderBy('l.createdAt', 'DESC');
    if (filters.from) qb.andWhere('l.createdAt >= :from', { from: `${filters.from} 00:00:00` });
    if (filters.to) qb.andWhere('l.createdAt < DATE_ADD(:to, INTERVAL 1 DAY)', { to: `${filters.to} 00:00:00` });
    const types = String(filters.type ?? '').split(',').map((x) => x.trim()).filter((x) => ['shipment', 'charge_shipment', 'consolidated'].includes(x));
    if (types.length) qb.andWhere('l.packageType IN (:...types)', { types });
    if (filters.q?.trim()) qb.andWhere('(l.trackingNumber LIKE :q OR l.consNumber LIKE :q)', { q: `%${filters.q.trim()}%` });

    const totalsRow = await qb
      .clone()
      .select("SUM(l.packageType = 'shipment')", 'shipments')
      .addSelect("SUM(l.packageType = 'charge_shipment')", 'chargeShipments')
      .addSelect("SUM(l.packageType = 'consolidated')", 'consolidated')
      .addSelect("SUM(COALESCE(JSON_EXTRACT(l.summary, '$.annulledAmount'), 0))", 'annulledAmount')
      .addSelect('COUNT(*)', 'total')
      .orderBy()
      .getRawOne();
    const items = await qb.skip((page - 1) * limit).take(limit).getMany();
    return {
      items,
      total: num(totalsRow?.total),
      page,
      limit,
      totals: {
        shipments: num(totalsRow?.shipments),
        chargeShipments: num(totalsRow?.chargeShipments),
        consolidated: num(totalsRow?.consolidated),
        annulledAmount: Math.round(num(totalsRow?.annulledAmount) * 100) / 100,
      },
    };
  }

  async historyItem(id: string) {
    const l = await this.logRepo.findOne({ where: { id } });
    if (!l) throw new NotFoundException('No se encontró ese registro del historial.');
    return l;
  }
}
