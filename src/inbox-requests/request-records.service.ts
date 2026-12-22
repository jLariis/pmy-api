import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { GuideRecord } from './request-guide.util';
import type { MessageGuide } from './request-messages.util';

export interface RequestRecord extends GuideRecord, MessageGuide {
  recipientPhone: string | null;
  commitDateTime: Date | null;
  subsidiaryName: string | null;
  dispatch: DispatchInfo | null;
}

export interface DispatchInfo {
  id: string;
  trackingNumber: string | null;
  day: string | null;
  open: boolean;
  /** Salida de anteayer o antes que nunca se cerró: el chofer ya no trae esos paquetes. */
  stale: boolean;
  routeName: string | null;
  vehicle: string | null;
  drivers: { name: string; phone: string | null }[];
}

const marks = (n: number) => Array(n).fill('?').join(',');
const localDay = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(0, 10);
/** Ya no lo trae el chofer aunque siga ligado a la salida. */
const BACK_IN_WAREHOUSE = new Set(['en_bodega']);

/** Lee del sistema los registros (paquetes y cargas F2) y salidas de un grupo de guías. Solo lectura. */
@Injectable()
export class RequestRecordsService {
  constructor(private readonly ds: DataSource) {}

  async dispatches(ids: string[], now = Date.now()): Promise<Map<string, DispatchInfo>> {
    const list = [...new Set(ids.filter(Boolean))];
    if (!list.length) return new Map();
    const m = marks(list.length);
    const [rows, routes, drivers]: any[][] = await Promise.all([
      this.ds.query(
        `SELECT d.id, d.trackingNumber, d.status, d.active, DATE_FORMAT(d.routeDate, '%Y-%m-%d') AS day, d.createdAt,
                v.name AS vehicleName, v.plateNumber,
                EXISTS (SELECT 1 FROM route_closure rc WHERE rc.package_dispatch_id = d.id) AS closed
         FROM package_dispatch d LEFT JOIN vehicle v ON v.id = d.vehicleId WHERE d.id IN (${m})`, list),
      this.ds.query(`SELECT x.dispatchId, r.name FROM package_dispatch_routes x JOIN route r ON r.id = x.routeId WHERE x.dispatchId IN (${m})`, list),
      this.ds.query(`SELECT x.dispatchId, dr.name, dr.phoneNumber FROM package_dispatch_drivers x JOIN driver dr ON dr.id = x.driverId WHERE x.dispatchId IN (${m})`, list),
    ]);
    const yesterday = localDay(now - 86_400_000);
    return new Map(
      rows.map((r) => {
        const open = !!Number(r.active) && ['Pendiente', 'En progreso'].includes(r.status) && !Number(r.closed);
        const day = r.day ?? localDay(new Date(r.createdAt).getTime());
        return [r.id, {
          id: r.id, trackingNumber: r.trackingNumber, day, open, stale: open && day < yesterday,
          routeName: routes.filter((x) => x.dispatchId === r.id).map((x) => x.name).join(', ') || null,
          vehicle: r.vehicleName || r.plateNumber || null,
          drivers: drivers.filter((x) => x.dispatchId === r.id).map((x) => ({ name: x.name, phone: x.phoneNumber || null })),
        }];
      }),
    );
  }

  async records(trackings: string[]): Promise<Map<string, RequestRecord[]>> {
    const list = [...new Set(trackings)];
    const out = new Map<string, RequestRecord[]>(list.map((t) => [t, []]));
    if (!list.length) return out;
    const pick = (table: string, kind: string) => `
      SELECT x.id, '${kind}' AS kind, x.trackingNumber, x.status, x.createdAt, x.subsidiaryId, x.routeId, x.recipientName, x.recipientAddress,
             x.recipientZip, x.recipientPhone, x.commitDateTime, s.name AS subsidiaryName
      FROM ${table} x LEFT JOIN subsidiary s ON s.id = x.subsidiaryId
      WHERE x.trackingNumber IN (${marks(list.length)}) AND x.active = 1`;
    const [a, b]: any[][] = await Promise.all([this.ds.query(pick('shipment', 'shipment'), list), this.ds.query(pick('charge_shipment', 'charge'), list)]);
    const rows = [...a, ...b];
    const disp = await this.dispatches(rows.map((r) => r.routeId));
    for (const r of rows) {
      const dispatch = r.routeId ? disp.get(r.routeId) ?? null : null;
      out.get(String(r.trackingNumber))?.push({
        id: r.id, kind: r.kind, status: r.status, createdAt: new Date(r.createdAt), subsidiaryId: r.subsidiaryId, subsidiaryName: r.subsidiaryName,
        dispatchId: r.routeId, dispatchOpen: !!dispatch?.open && !BACK_IN_WAREHOUSE.has(r.status), dispatch,
        dispatchStale: !!dispatch?.stale, driverKey: dispatch?.drivers.map((d) => d.name).sort().join('|') || null,
        trackingNumber: String(r.trackingNumber), recipientName: r.recipientName, recipientAddress: r.recipientAddress, recipientZip: r.recipientZip,
        recipientPhone: r.recipientPhone, commitDateTime: r.commitDateTime ? new Date(r.commitDateTime) : null,
      });
    }
    return out;
  }
}
