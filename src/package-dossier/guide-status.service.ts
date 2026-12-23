import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DispatchStatus } from 'src/common/enums/dispatch-enum';
import { WarehouseOutbound } from 'src/entities/warehouse-outbound.entity';
import { carrierNoteEs } from './carrier-note.util';
import {
  cleanNote,
  GUIDE_STATUS_MAX,
  GuideAlert,
  GuideEvent,
  GuideRecord,
  guessCarrier,
  isDhlPieceId,
  latestEvent,
  normalizeGuideList,
  recordsForQuery,
  resolveGuide,
} from './guide-status.util';
import { buildQueryVariants, userLabel } from './package-dossier.util';
import { findTransferOutbound, loadTransferOutbounds, TRANSFER_NOTE } from './transfer-notes';

export interface GuideStatusPiece {
  key: string;
  kind: 'shipment' | 'charge';
  consNumber: string | null;
  status: string;
  lastMovementAt: string | null;
  active: boolean;
}

export interface GuideStatusRow {
  /** Lo que se pegó (guía o JD de pieza). */
  query: string;
  found: boolean;
  carrier: string;
  alerts: GuideAlert[];
  recordId: string | null;
  trackingNumber: string;
  kind: 'shipment' | 'charge' | null;
  status: string | null;
  subsidiaryName: string | null;
  lastMovement: { date: string; code: string | null; description: string | null } | null;
  consNumber: string | null;
  commitDateTime: string | null;
  createdAt: string | null;
  driver: string | null;
  vehicle: string | null;
  departureAt: string | null;
  unloadedBy: string | null;
  inventoriedBy: string | null;
  recipientName: string | null;
  recipientZip: string | null;
  /** Solo cuando la guía tiene más de un registro (piezas DHL o cargas anteriores). */
  pieces: GuideStatusPiece[];
}

export interface GuideStatusReport {
  generatedAt: string;
  rows: GuideStatusRow[];
}

interface Row extends GuideRecord {
  subsidiaryName: string | null;
  consNumber: string | null;
  commitDateTime: Date | null;
  recipientName: string | null;
  recipientZip: string | null;
  unloadedBy: string | null;
}

interface StatusEvent extends GuideEvent {
  createdAt: Date | null;
}

interface Departure {
  date: Date;
  driver: string | null;
  vehicle: string | null;
}

const CHUNK = 800;
const chunk = <T>(arr: T[]): T[][] =>
  Array.from({ length: Math.ceil(arr.length / CHUNK) }, (_, i) => arr.slice(i * CHUNK, (i + 1) * CHUNK));

const iso = (d?: Date | null): string | null => (d ? new Date(d).toISOString() : null);

/** Reporte "Estatus de guías": una fila por guía pegada, en el mismo orden. Solo lectura. */
@Injectable()
export class GuideStatusService {
  constructor(private readonly ds: DataSource) {}

  async getReport(rawList: unknown): Promise<GuideStatusReport> {
    const queries = normalizeGuideList(rawList);
    if (!queries.length) throw new BadRequestException('Pega al menos una guía.');
    if (queries.length > GUIDE_STATUS_MAX) {
      throw new BadRequestException(`Son ${queries.length} guías; el máximo por consulta es ${GUIDE_STATUS_MAX}.`);
    }

    const variants = new Map(queries.map((q) => [q, buildQueryVariants(q)]));
    const pieceIds = queries.filter(isDhlPieceId).flatMap((q) => variants.get(q)!);
    const tracking = queries.filter((q) => !isDhlPieceId(q));

    const [shipments, charges] = await Promise.all([this.loadShipments(tracking, pieceIds), this.loadCharges(tracking)]);
    const records = [...shipments, ...charges];
    const shipmentIds = shipments.map((r) => r.id);
    const chargeIds = charges.map((r) => r.id);

    const [lastEvents, departures, inventories] = await Promise.all([
      this.loadLastEvents(shipmentIds, chargeIds),
      this.loadDepartures(shipmentIds, chargeIds),
      this.loadInventoriedBy(shipmentIds, chargeIds),
    ]);
    const transfers = await loadTransferOutbounds(
      this.ds,
      [...lastEvents.values()].filter((e) => TRANSFER_NOTE.test(e.notes ?? '')).map((e) => e.date),
    );

    // Por guía o por pieza, para no recorrer todos los registros en cada una de las guías pegadas.
    const byTracking = new Map<string, Row[]>();
    for (const r of records) {
      const key = r.trackingNumber.toUpperCase();
      byTracking.set(key, [...(byTracking.get(key) ?? []), r]);
    }

    const now = new Date();
    const rows = queries.map((query) => {
      const candidates = isDhlPieceId(query) ? shipments : byTracking.get(query) ?? [];
      const mine = recordsForQuery(query, variants.get(query)!, candidates);
      const resolved = resolveGuide(mine, lastEvents, now);
      if (!resolved) return this.notFound(query);
      const { record, alerts } = resolved;
      const last = lastEvents.get(record.id);
      const departure = this.latestDeparture(record.id, departures.get(record.id), last, transfers);

      return {
        query,
        found: true,
        carrier: record.shipmentType,
        alerts,
        recordId: record.id,
        trackingNumber: record.trackingNumber,
        kind: record.kind,
        status: record.status,
        subsidiaryName: record.subsidiaryName,
        lastMovement: last ? { date: last.date.toISOString(), code: last.code, description: carrierNoteEs(cleanNote(last.notes), last.code) } : null,
        consNumber: record.consNumber,
        commitDateTime: iso(record.commitDateTime),
        createdAt: iso(record.createdAt),
        driver: departure?.driver ?? null,
        vehicle: departure?.vehicle ?? null,
        departureAt: iso(departure?.date),
        unloadedBy: record.unloadedBy,
        inventoriedBy: inventories.get(record.id) ?? null,
        recipientName: record.recipientName,
        recipientZip: record.recipientZip,
        pieces:
          mine.length > 1
            ? [...mine]
                .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
                .map((r) => ({
                  key: r.dhlUniqueId || r.trackingNumber,
                  kind: r.kind,
                  consNumber: r.consNumber,
                  status: r.status,
                  lastMovementAt: iso(lastEvents.get(r.id)?.date),
                  active: r.active,
                }))
            : [],
      } satisfies GuideStatusRow;
    });

    return { generatedAt: now.toISOString(), rows };
  }

  private notFound(query: string): GuideStatusRow {
    return {
      query, found: false, carrier: guessCarrier(query), alerts: ['no_encontrada'], recordId: null, trackingNumber: query,
      kind: null, status: null, subsidiaryName: null, lastMovement: null, consNumber: null, commitDateTime: null, createdAt: null,
      driver: null, vehicle: null, departureAt: null, unloadedBy: null, inventoriedBy: null, recipientName: null, recipientZip: null,
      pieces: [],
    };
  }

  /** Una transferencia entre bodegas también es una salida con chofer: gana la más nueva. */
  private latestDeparture(
    recordId: string,
    departure: Departure | undefined,
    last: GuideEvent | undefined,
    transfers: WarehouseOutbound[],
  ): Departure | undefined {
    if (!last || !TRANSFER_NOTE.test(last.notes ?? '')) return departure;
    const o = findTransferOutbound(transfers, recordId, last.date);
    if (!o || (departure && departure.date > last.date)) return departure;
    return {
      date: last.date,
      driver: o.drivers?.map((d) => d.name).filter(Boolean).join(', ') || null,
      vehicle: o.vehicle ? o.vehicle.name || o.vehicle.code || o.vehicle.plateNumber : null,
    };
  }

  private async inChunks(ids: string[], sql: (placeholders: string) => string): Promise<any[]> {
    const parts = await Promise.all(chunk([...new Set(ids)]).map((part) => this.ds.query(sql(part.map(() => '?').join(',')), part)));
    return parts.flat();
  }

  private toRow(r: any, kind: 'shipment' | 'charge'): Row {
    return {
      id: r.id,
      kind,
      trackingNumber: r.trackingNumber,
      dhlUniqueId: r.dhlUniqueId ?? null,
      shipmentType: r.shipmentType,
      status: r.status,
      active: !!Number(r.active),
      consolidatedId: r.consolidatedId ?? null,
      chargeId: r.chargeId ?? null,
      createdAt: new Date(r.createdAt),
      subsidiaryName: r.subsidiaryName ?? null,
      consNumber: r.consNumber || null,
      commitDateTime: r.commitDateTime ? new Date(r.commitDateTime) : null,
      recipientName: r.recipientName || null,
      recipientZip: r.recipientZip || null,
      unloadedBy: userLabel({ name: r.uName, lastName: r.uLastName, email: r.uEmail }),
    };
  }

  private async loadShipments(tracking: string[], pieceIds: string[]): Promise<Row[]> {
    const sql = (column: string) => (ph: string) => `
      SELECT s.id, s.trackingNumber, s.dhlUniqueId, s.shipmentType, s.status, s.active, s.consolidatedId, s.createdAt,
             s.commitDateTime, s.recipientName, s.recipientZip, sub.name AS subsidiaryName,
             COALESCE(c.consNumber, s.consNumber) AS consNumber, u.name AS uName, u.lastName AS uLastName, u.email AS uEmail
      FROM shipment s
      LEFT JOIN subsidiary sub ON sub.id = s.subsidiaryId
      LEFT JOIN consolidated c ON c.id = s.consolidatedId
      LEFT JOIN unloading ul ON ul.id = s.unloadingId
      LEFT JOIN user u ON u.id = ul.createdById
      WHERE s.${column} IN (${ph})`;
    const [a, b] = await Promise.all([
      this.inChunks(tracking, sql('trackingNumber')),
      this.inChunks(pieceIds, sql('dhlUniqueId')),
    ]);
    const byId = new Map([...a, ...b].map((r) => [r.id, r]));
    return [...byId.values()].map((r) => this.toRow(r, 'shipment'));
  }

  private async loadCharges(tracking: string[]): Promise<Row[]> {
    const rows = await this.inChunks(tracking, (ph) => `
      SELECT s.id, s.trackingNumber, s.shipmentType, s.status, s.active, s.consolidatedId, s.chargeId, s.createdAt,
             s.commitDateTime, s.recipientName, s.recipientZip, sub.name AS subsidiaryName,
             COALESCE(ch.consNumber, c.consNumber, s.consNumber) AS consNumber, u.name AS uName, u.lastName AS uLastName, u.email AS uEmail
      FROM charge_shipment s
      LEFT JOIN subsidiary sub ON sub.id = s.subsidiaryId
      LEFT JOIN consolidated c ON c.id = s.consolidatedId
      LEFT JOIN charge ch ON ch.id = s.chargeId
      LEFT JOIN unloading ul ON ul.id = s.unloadingId
      LEFT JOIN user u ON u.id = ul.createdById
      WHERE s.trackingNumber IN (${ph})`);
    return rows.map((r) => this.toRow(r, 'charge'));
  }

  private async loadLastEvents(shipmentIds: string[], chargeIds: string[]): Promise<Map<string, StatusEvent>> {
    const sql = (fk: string) => (ph: string) =>
      `SELECT ${fk} AS id, exceptionCode, notes, timestamp AS ts, createdAt FROM shipment_status WHERE ${fk} IN (${ph})`;
    const rows = (
      await Promise.all([this.inChunks(shipmentIds, sql('shipmentId')), this.inChunks(chargeIds, sql('chargeShipmentId'))])
    ).flat();
    const byId = new Map<string, StatusEvent[]>();
    for (const r of rows) {
      const list = byId.get(r.id) ?? [];
      list.push({
        date: new Date(r.ts),
        createdAt: r.createdAt ? new Date(r.createdAt) : null,
        code: r.exceptionCode?.trim() || null,
        notes: r.notes ?? null,
      });
      byId.set(r.id, list);
    }
    return new Map([...byId].map(([id, events]) => [id, latestEvent(events)!]));
  }

  /** Última salida a ruta de cada registro (no cuenta las canceladas ni las eliminadas). */
  private async loadDepartures(shipmentIds: string[], chargeIds: string[]): Promise<Map<string, Departure>> {
    const fields = `d.id AS dispatchId, d.createdAt, COALESCE(NULLIF(v.name, ''), NULLIF(v.code, ''), v.plateNumber) AS vehicle`;
    const valid = `d.active = 1 AND d.status <> '${DispatchStatus.CANCELADA}'`;
    const history = (fk: string) => (ph: string) => `
      SELECT h.${fk} AS id, ${fields} FROM package_dispatch_history h
      JOIN package_dispatch d ON d.id = h.dispatchId LEFT JOIN vehicle v ON v.id = d.vehicleId
      WHERE h.${fk} IN (${ph}) AND ${valid}`;
    // Datos viejos: la salida solo quedó en el propio envío, sin renglón de historial.
    const live = (table: string) => (ph: string) => `
      SELECT s.id, ${fields} FROM ${table} s
      JOIN package_dispatch d ON d.id = s.routeId LEFT JOIN vehicle v ON v.id = d.vehicleId
      WHERE s.id IN (${ph}) AND ${valid}`;
    const rows = (
      await Promise.all([
        this.inChunks(shipmentIds, history('shipmentId')),
        this.inChunks(chargeIds, history('chargeShipmentId')),
        this.inChunks(shipmentIds, live('shipment')),
        this.inChunks(chargeIds, live('charge_shipment')),
      ])
    ).flat();

    const last = new Map<string, any>();
    for (const r of rows) {
      const prev = last.get(r.id);
      if (!prev || new Date(r.createdAt) > new Date(prev.createdAt)) last.set(r.id, r);
    }
    const drivers = await this.inChunks([...last.values()].map((r) => r.dispatchId), (ph) => `
      SELECT p.dispatchId, dr.name FROM package_dispatch_drivers p JOIN driver dr ON dr.id = p.driverId
      WHERE p.dispatchId IN (${ph}) ORDER BY dr.name`);
    const names = new Map<string, string[]>();
    for (const d of drivers) if (d.name) names.set(d.dispatchId, [...(names.get(d.dispatchId) ?? []), d.name]);

    return new Map(
      [...last].map(([id, r]) => [
        id,
        { date: new Date(r.createdAt), driver: names.get(r.dispatchId)?.join(', ') ?? null, vehicle: r.vehicle ?? null },
      ]),
    );
  }

  private async loadInventoriedBy(shipmentIds: string[], chargeIds: string[]): Promise<Map<string, string | null>> {
    const sql = (pivot: string, fk: string) => (ph: string) => `
      SELECT p.${fk} AS id, i.inventoryDate, u.name, u.lastName, u.email FROM ${pivot} p
      JOIN inventory i ON i.id = p.inventoryId LEFT JOIN user u ON u.id = i.createdById
      WHERE p.${fk} IN (${ph})`;
    const rows = (
      await Promise.all([
        this.inChunks(shipmentIds, sql('inventory_shipment', 'shipmentId')),
        this.inChunks(chargeIds, sql('inventory_charge_shipments', 'chargeShipmentId')),
      ])
    ).flat();
    const last = new Map<string, any>();
    for (const r of rows) {
      const prev = last.get(r.id);
      if (!prev || new Date(r.inventoryDate) > new Date(prev.inventoryDate)) last.set(r.id, r);
    }
    return new Map([...last].map(([id, r]) => [id, userLabel(r)]));
  }
}
