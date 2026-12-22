import { countPriority, staleBefore } from '../../inbox-requests/request-guide.util';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { DateTime } from 'luxon';
import pLimit from 'p-limit';
import { MonitoringContactLog, Subsidiary } from 'src/entities';
import { GeocodeService } from 'src/geocode/geocode.service';
import { PackageDispatchService } from 'src/package-dispatch/package-dispatch.service';
import { MonitoringService, stopKeyOf } from '../monitoring.service';
import {
  FINAL, DEX, DELIVERED, arrivalByStop, paceStopsPerHour, filterOutlierCoords, haversineKm, estimateReturnMinutes, routePhase, stopStateOf, LatLng,
  resolvePackage, eventKey, DbFinal, dueBucket, routeAlerts, stopGaps, DueBucket,
} from './live-v2.util';

const TZ = 'America/Hermosillo';
const OUT_OF_ZONE_KM = 25;
const COORDS_RETRY_MS = 2 * 60_000;
type RawCoord = { lat: number | null; lng: number | null; approx: boolean; at: number };
const DEFAULT_RETURN_MIN = 30;

export interface LiveV2Event {
  id: string; at: string; status: string; exceptionCode: string | null;
  dispatchId: string; trackingNumber: string; isCharge: boolean;
  recipientName: string | null; recipientAddress: string | null; stopKey: string;
}

/**
 * Monitoreo en vivo v2 (torre de control + carriles). SOLO superadmin.
 * Reutiliza getLiveRouteStatus (y su caché de 75 s → no le pega más a FedEx) y
 * le agrega: llegada por parada, fase de la ruta (termina con el cierre),
 * cierre estimado y coordenadas con descarte de las que caen fuera de zona.
 */
@Injectable()
export class MonitoringLiveV2Service {
  private readonly logger = new Logger(MonitoringLiveV2Service.name);
  /** Coordenadas crudas (sin filtro de zona) por ruta → parada. Vive lo que el proceso. */
  private readonly coordsCache = new Map<string, Map<string, RawCoord>>();

  constructor(
    private readonly monitoring: MonitoringService,
    private readonly dispatches: PackageDispatchService,
    private readonly geocode: GeocodeService,
    private readonly dataSource: DataSource,
    @InjectRepository(Subsidiary) private readonly subsidiaries: Repository<Subsidiary>,
    @InjectRepository(MonitoringContactLog) private readonly contacts: Repository<MonitoringContactLog>,
  ) {}

  /** Vehículo, códigos de ruta, choferes (con teléfono y licencia) y quién creó la salida, en 3 consultas. */
  private async dispatchDetails(ids: string[]) {
    const out = new Map<string, { vehicle: any; routeCodes: string[]; drivers: any[]; createdByName: string | null }>();
    if (!ids.length) return out;
    const [veh, rts, drs] = await Promise.all([
      this.dataSource.query(
        `SELECT d.id, v.id vid, v.code, v.name, v.plateNumber, v.brand, v.model, v.type, v.capacity, v.kms, v.status,
                v.nextMaintenanceDate, v.policyExpirationDate, v.lastMaintenanceKms, v.maintenanceIntervalKms,
                TRIM(CONCAT(COALESCE(u.name,''),' ',COALESCE(u.lastName,''))) createdByName
         FROM package_dispatch d LEFT JOIN vehicle v ON v.id = d.vehicleId LEFT JOIN user u ON u.id = d.createdById
         WHERE d.id IN (?)`, [ids]),
      this.dataSource.query(
        `SELECT pdr.dispatchId, r.code FROM package_dispatch_routes pdr JOIN route r ON r.id = pdr.routeId WHERE pdr.dispatchId IN (?)`, [ids]),
      this.dataSource.query(
        `SELECT pdd.dispatchId, dr.id, dr.name, dr.phoneNumber, dr.licenseExpiration
         FROM package_dispatch_drivers pdd JOIN driver dr ON dr.id = pdd.driverId WHERE pdd.dispatchId IN (?)`, [ids]),
    ]);
    const iso = (d: any) => (d ? new Date(d).toISOString() : null);
    for (const r of veh) {
      out.set(r.id, {
        vehicle: r.vid ? {
          id: r.vid, code: r.code || null, name: r.name || null, plate: r.plateNumber || null, brand: r.brand || null, model: r.model || null,
          type: r.type || null, capacity: r.capacity != null ? Number(r.capacity) : null, kms: r.kms != null ? Number(r.kms) : null,
          status: r.status || null, nextMaintenanceDate: iso(r.nextMaintenanceDate), policyExpirationDate: iso(r.policyExpirationDate),
          lastMaintenanceKms: r.lastMaintenanceKms != null ? Number(r.lastMaintenanceKms) : null,
          maintenanceIntervalKms: r.maintenanceIntervalKms != null ? Number(r.maintenanceIntervalKms) : null,
        } : null,
        routeCodes: [], drivers: [], createdByName: r.createdByName || null,
      });
    }
    for (const r of rts) if (r.code) out.get(r.dispatchId)?.routeCodes.push(String(r.code).trim());
    for (const r of drs) out.get(r.dispatchId)?.drivers.push({ id: r.id, name: r.name, phone: r.phoneNumber || null, licenseExpiration: iso(r.licenseExpiration) });
    return out;
  }

  /** Guías de una solicitud abierta de la Bandeja que van en estas rutas (prioridad MÁXIMA). */
  private async maxPriorityGuides(ids: string[]) {
    const out = new Map<string, { requestId: string; type: string; subject: string; deadlineAt: string | null; driverNotified: boolean }>();
    if (!ids.length) return out;
    try {
      const rows: any[] = await this.dataSource.query(
        `SELECT g.dispatchId, g.trackingNumber, g.driverNotifiedDispatchId, r.id AS requestId, r.type, r.subject, r.deadlineAt
         FROM inbox_request_guide g JOIN inbox_request r ON r.id = g.requestId
         WHERE r.status = 'abierta' AND g.maxPriority = 1 AND g.dispatchId IN (?) ORDER BY r.receivedAt`, [ids]);
      for (const r of rows) {
        out.set(`${r.dispatchId}|${r.trackingNumber}`, {
          requestId: r.requestId, type: r.type, subject: r.subject, deadlineAt: r.deadlineAt ? new Date(r.deadlineAt).toISOString() : null,
          driverNotified: r.driverNotifiedDispatchId === r.dispatchId,
        });
      }
    } catch (e: any) {
      this.logger.warn(`live-v2: prioridad máxima no disponible: ${e?.message}`); // el tablero sigue sin la marca
    }
    return out;
  }

  /** Registra un contacto (llamada / WhatsApp) hecho desde la pantalla. */
  async createContact(body: any, actor: { userId?: string; name?: string }) {
    const row = this.contacts.create({
      dispatchId: body.dispatchId, subsidiaryId: body.subsidiaryId ?? null, targetType: body.targetType, targetName: String(body.targetName).slice(0, 255),
      phone: String(body.phone).slice(0, 40), channel: body.channel, template: body.template ? String(body.template).slice(0, 40) : null,
      message: body.message ? String(body.message).slice(0, 2000) : null, trackingNumber: body.trackingNumber ?? null,
      stopKey: body.stopKey ? String(body.stopKey).slice(0, 600) : null, createdById: actor.userId ?? null, createdByName: actor.name ?? null,
      // Desde la app (UTC): el DEFAULT CURRENT_TIMESTAMP depende de la zona del servidor MySQL.
      createdAt: new Date(),
    });
    return this.toContactDto(await this.contacts.save(row));
  }

  private toContactDto(c: MonitoringContactLog) {
    return {
      id: c.id, at: new Date(c.createdAt).toISOString(), dispatchId: c.dispatchId, targetType: c.targetType, targetName: c.targetName,
      phone: c.phone, channel: c.channel, template: c.template, message: c.message, trackingNumber: c.trackingNumber, stopKey: c.stopKey,
      createdByName: c.createdByName,
    };
  }

  private async fetchContacts(dispatchIds: string[], since: Date) {
    if (!dispatchIds.length) return [];
    const rows = await this.contacts.createQueryBuilder('c')
      .where('c.dispatchId IN (:...ids)', { ids: dispatchIds }).andWhere('c.createdAt > :since', { since })
      .orderBy('c.createdAt', 'DESC').limit(200).getMany();
    return rows.map((c) => this.toContactDto(c));
  }

  private dayStart(date: string) {
    return DateTime.fromISO(date, { zone: TZ }).startOf('day').toJSDate();
  }

  /** Eventos FINALES (entrega/DEX) de las guías normales Y F2 de estas rutas, desde `since`. */
  private async fetchFinalEvents(dispatchIds: string[], since: Date): Promise<LiveV2Event[]> {
    if (!dispatchIds.length) return [];
    const ids = dispatchIds.map(() => '?').join(',');
    const sts = [...FINAL].map(() => '?').join(',');
    const pick = (table: string, col: string, isCharge: number) => `
      SELECT ss.id, ss.status, ss.exceptionCode, ss.timestamp AS at, x.routeId AS dispatchId, x.trackingNumber,
             x.recipientName, x.recipientAddress, x.recipientZip, ${isCharge} AS isCharge
      FROM shipment_status ss JOIN ${table} x ON x.id = ss.${col}
      WHERE x.routeId IN (${ids}) AND ss.timestamp >= ? AND ss.status IN (${sts})`;
    const params = [...dispatchIds, since, ...FINAL];
    const rows: any[] = await this.dataSource.query(
      `${pick('shipment', 'shipmentId', 0)} UNION ALL ${pick('charge_shipment', 'chargeShipmentId', 1)} ORDER BY at ASC`,
      [...params, ...params],
    );
    return rows.map((r) => ({
      id: eventKey(String(r.dispatchId), String(r.trackingNumber), String(r.status)),
      at: new Date(r.at).toISOString(), status: String(r.status).toLowerCase(), exceptionCode: String(r.exceptionCode ?? '').trim() || null,
      dispatchId: String(r.dispatchId), trackingNumber: String(r.trackingNumber), isCharge: !!Number(r.isCharge),
      recipientName: r.recipientName ?? null, recipientAddress: r.recipientAddress ?? null, stopKey: stopKeyOf(r),
    }));
  }

  /**
   * Coordenadas por parada SIN bloquear el tablero: las que faltan se
   * geocodifican en segundo plano (la cascada va a ~1 consulta/s) y el siguiente
   * refresco (20 s) ya las trae. Solo se piden las faltantes; las que no se
   * pudieron ubicar (límite del servicio, dirección vaga) se reintentan cada 2 min.
   * El filtro de "fuera de zona" se aplica sobre el conjunto actual en cada llamada.
   */
  private stopCoords(dispatchId: string, stops: any[]) {
    const now = Date.now();
    const raw = this.coordsCache.get(dispatchId) ?? new Map<string, RawCoord>();
    this.coordsCache.set(dispatchId, raw);
    const missing = stops.filter((s) => {
      const c = raw.get(s.stopKey);
      return !c || (c.lat == null && now - c.at > COORDS_RETRY_MS);
    });
    if (missing.length && !this.coordsJobs.has(dispatchId)) {
      const job = this.geocodeStops(raw, missing)
        .catch((e) => this.logger.warn(`live-v2: geocoding ruta ${dispatchId}: ${e?.message}`))
        .finally(() => this.coordsJobs.delete(dispatchId));
      this.coordsJobs.set(dispatchId, job);
    }
    const current = stops.map((s) => ({ key: s.stopKey as string, ...(raw.get(s.stopKey) ?? { lat: null, lng: null, approx: false }) }));
    return new Map(filterOutlierCoords(current, OUT_OF_ZONE_KM).map((p) => [p.key, { lat: p.lat, lng: p.lng, approx: p.approx || p.outOfZone }]));
  }

  private readonly coordsJobs = new Map<string, Promise<unknown>>();

  /** Confianza: approx = centroide de CP/ciudad (no la dirección exacta). */
  private async geocodeStops(raw: Map<string, RawCoord>, stops: any[]) {
    for (const s of stops) {
      let c: RawCoord = { lat: null, lng: null, approx: false, at: Date.now() };
      try {
        const g = (await this.geocode.geocode({ address: s.recipientAddress, city: s.recipientCity, zip: s.recipientZip, acceptCachedCentroid: true }))[0];
        if (g) c = { lat: Number(g.lat), lng: Number(g.lon), approx: !(g.source === 'address' || g.source === 'manual'), at: Date.now() };
      } catch { /* se reintenta en COORDS_RETRY_MS */ }
      raw.set(s.stopKey, c); // incremental: el tablero ve cada parada en cuanto se ubica
    }
  }

  /** Avance de las guías con prioridad máxima de la sucursal (también las que no van en ruta). */
  private async priorityTotals(subsidiaryId: string) {
    try {
      const rows: any[] = await this.dataSource.query(
        `SELECT g.situation, g.systemStatus, g.fedexStatus, d.id AS dispatchId
         FROM inbox_request_guide g JOIN inbox_request r ON r.id = g.requestId
         -- una salida vieja que nunca se cerró no es "en ruta"
         LEFT JOIN package_dispatch d ON d.id = g.dispatchId AND d.createdAt >= ?
         WHERE r.status = 'abierta' AND r.subsidiaryId = ? AND r.type IN ('entregar','regresar','localizar')`, [staleBefore(), subsidiaryId]);
      return countPriority(rows);
    } catch (e: any) {
      this.logger.warn(`live-v2: totales de prioridad no disponibles: ${e?.message}`);
      return null;
    }
  }

  async getBoard(subsidiaryId: string, date: string) {
    const now = Date.now();
    const sub = await this.subsidiaries.findOne({ where: { id: subsidiaryId } });
    const base: LatLng | null = sub?.latitude != null && sub?.longitude != null ? { lat: Number(sub.latitude), lng: Number(sub.longitude) } : null;
    const list = await this.dispatches.findBySubsidiaryAndDate(subsidiaryId, date);
    const [events, details, maxPriority, priority] = await Promise.all([

      this.fetchFinalEvents(list.map((d) => d.id), this.dayStart(date)),
      this.dispatchDetails(list.map((d) => d.id)),
      this.maxPriorityGuides(list.map((d) => d.id)),
      date === DateTime.now().setZone(TZ).toISODate() ? this.priorityTotals(subsidiaryId) : null,
    ]);
    const limit = pLimit(3);
    const dayStartMs = this.dayStart(date).getTime();
    const isToday = date === DateTime.now().setZone(TZ).toISODate();

    const routes = await Promise.all(list.map((d) => limit(async () => {
      const live: any = await this.monitoring.getLiveRouteStatus(d.id).catch((e) => {
        this.logger.warn(`live-v2: ruta ${d.id} sin estatus: ${e?.message}`);
        return null;
      });
      if (!live) return null;
      const startAt = new Date(live.startTime || live.createdAt).getTime();
      const evs = events.filter((e) => e.dispatchId === d.id);
      const arrivals = arrivalByStop(evs.map((e) => ({ stopKey: e.stopKey, status: e.status, at: Date.parse(e.at) })), startAt);
      const lastFinalByTn = new Map<string, DbFinal>();
      for (const e of evs) lastFinalByTn.set(e.trackingNumber, { status: e.status, at: e.at, exceptionCode: e.exceptionCode });
      const coords = this.stopCoords(d.id, live.stops);
      const dayEnd = DateTime.fromISO(date, { zone: TZ }).endOf('day').toMillis();

      let stops = live.stops.map((s: any) => {
        const pkgs = s.packages.map((p: any) => {
          // Un DEX/entrega de ANTES de esta salida es de un intento anterior: no cuenta hoy.
          const r = resolvePackage(p, startAt, lastFinalByTn.get(p.trackingNumber));
          return {
            trackingNumber: p.trackingNumber, status: r.status, isCharge: p.isCharge,
            statusAt: r.statusAt ?? (FINAL.has(r.status) ? null : p.lastScanAt ?? null),
            exceptionCode: r.exceptionCode, previous: r.previous,
            carrier: p.carrier ? String(p.carrier).toLowerCase() : null, hasScanToday: !!p.hasScanToday,
            maxPriority: maxPriority.get(`${d.id}|${p.trackingNumber}`) ?? null,
            commitDateTime: p.commitDateTime, payment: p.payment, recipientPhone: p.recipientPhone ?? null,
          };
        });
        const state = stopStateOf(pkgs.map((p: any) => p.status));
        // Si FedEx ya lo reporta resuelto pero aún no está en shipment_status, cae al último escaneo.
        const resolvedAt = pkgs.map((p: any) => (FINAL.has(p.status) && p.statusAt ? Date.parse(p.statusAt) : 0)).reduce((m: number, x: number) => Math.max(m, x), 0);
        const arr = arrivals.get(s.stopKey) ?? (state !== 'pending' && resolvedAt ? resolvedAt : null);
        const c = coords.get(s.stopKey);
        return {
          stopKey: s.stopKey, recipientName: s.recipientName, recipientAddress: s.recipientAddress, recipientZip: s.recipientZip,
          recipientPhone: pkgs.find((p: any) => p.recipientPhone)?.recipientPhone ?? null,
          state, arrivalAt: arr ? new Date(arr).toISOString() : null, sequence: null as number | null,
          lat: c?.lat ?? null, lng: c?.lng ?? null, approx: !!c?.approx, packages: pkgs,
        };
      });
      const visited = stops.filter((s: any) => s.arrivalAt).sort((a: any, b: any) => a.arrivalAt.localeCompare(b.arrivalAt));
      visited.forEach((s: any, i: number) => (s.sequence = i + 1));
      stops = [...visited, ...stops.filter((s: any) => !s.arrivalAt)];

      const pending = stops.filter((s: any) => s.state === 'pending' || s.state === 'partial').length;
      const firstArr = visited[0] ? Date.parse(visited[0].arrivalAt) : null;
      const lastV = visited[visited.length - 1];
      const lastArr = lastV ? Date.parse(lastV.arrivalAt) : null;
      // Ritmo de trabajo: paradas por hora entre la primera y la última llegada (no hasta "ahora").
      const pace = paceStopsPerHour(visited.map((s: any) => Date.parse(s.arrivalAt)));
      const lastEvt = evs.length ? Date.parse(evs[evs.length - 1].at) : null;
      const lastAct = Math.max(lastEvt ?? 0, live.analysis.lastActivityAt ? Date.parse(live.analysis.lastActivityAt) : 0) || null;
      const from = lastV?.lat != null ? { lat: lastV.lat, lng: lastV.lng } : null;
      const returnMinutes = base && from ? estimateReturnMinutes(haversineKm(from, base)) : DEFAULT_RETURN_MIN;
      const ph = routePhase({
        now, startAt, closeAt: live.routeClosedAt ? Date.parse(live.routeClosedAt) : null,
        pendingStops: pending, lastArrivalAt: lastArr, lastActivityAt: lastAct, pacePerHour: pace, returnMinutes,
      });

      const allPk = stops.flatMap((s: any) => s.packages);
      const det = details.get(d.id);

      // R3 — riesgo de Local Delay (el rezago de días anteriores va aparte), cobros,
      // escaneo de la sucursal de hoy, huecos y semáforo de la ruta.
      const pend = allPk.filter((p: any) => !FINAL.has(p.status));
      const buckets = pend.map((p: any) => dueBucket(p.commitDateTime ? Date.parse(p.commitDateTime) : null, now, dayStartMs, dayEnd));
      const nb = (b: DueBucket) => buckets.filter((x: DueBucket | null) => x === b).length;
      const withPay = allPk.filter((p: any) => p.payment && Number(p.payment.amount) > 0);
      const sumPay = (list: any[]) => Math.round(list.reduce((a, p) => a + Number(p.payment.amount), 0) * 100) / 100;
      const cashTotal = sumPay(withPay), cashCollected = sumPay(withPay.filter((p: any) => DELIVERED.has(p.status)));
      // El escaneo "de hoy" solo tiene sentido viendo el día de hoy.
      const noScan = isToday ? pend.filter((p: any) => p.carrier === 'fedex' && !p.hasScanToday).length : 0;
      const gapsInfo = stopGaps(visited.map((s: any) => ({ at: Date.parse(s.arrivalAt), label: s.recipientName || s.recipientAddress || null })));
      const risk = { overdue: nb('overdue'), dueSoon: nb('soon'), dueToday: nb('overdue') + nb('soon') + nb('today'), backlog: nb('backlog') };
      const { alerts, severity } = routeAlerts({
        closed: ph.phase === 'closed', phase: ph.phase, overdue: risk.overdue, dueSoon: risk.dueSoon, backlog: risk.backlog,
        longestGap: gapsInfo.longest, visited: visited.length, idleMinutes: ph.idleMinutes,
        dexStops: stops.filter((s: any) => s.state === 'dex').length, noScan,
      });
      return {
        vehicle: det?.vehicle ?? null, routeCodes: det?.routeCodes ?? [], drivers: det?.drivers ?? [], createdByName: det?.createdByName ?? null,
        id: live.id, trackingNumber: live.trackingNumber, routeNames: live.routeNames, driverNames: live.driverNames,
        vehiclePlate: live.vehiclePlate, createdAt: live.createdAt, startTime: live.startTime, routeClosedAt: live.routeClosedAt,
        phase: ph.phase, closeEta: ph.closeEta ? new Date(ph.closeEta).toISOString() : null,
        idleMinutes: ph.idleMinutes, minutesWithoutClosure: ph.minutesWithoutClosure,
        lastActivityAt: lastAct ? new Date(lastAct).toISOString() : null, paceCompletedPerHour: pace, returnMinutes,
        lastFedexCheckAt: live.lastFedexCheckAt,
        /** true mientras se geocodifican sus paradas en segundo plano (el mapa se completa en el siguiente refresco). */
        coordsPending: this.coordsJobs.has(d.id),
        totals: {
          packages: allPk.length,
          delivered: allPk.filter((p: any) => DELIVERED.has(p.status)).length,
          dex: allPk.filter((p: any) => DEX.has(p.status)).length,
          pending: allPk.filter((p: any) => !FINAL.has(p.status)).length,
          dueToday: risk.dueToday,
          paymentsPendingTotal: live.analysis.paymentsPendingTotal ?? 0,
        },
        risk,
        cash: { collected: cashCollected, total: cashTotal, pending: Math.round((cashTotal - cashCollected) * 100) / 100, count: withPay.length },
        scanCode: live.scanCode ?? null, scanApplies: isToday, noScan,
        counts: {
          normal: allPk.filter((p: any) => !p.isCharge).length, f2: allPk.filter((p: any) => p.isCharge).length,
          fedex: allPk.filter((p: any) => p.carrier === 'fedex').length, dhl: allPk.filter((p: any) => p.carrier === 'dhl').length,
        },
        gaps: gapsInfo,
        alerts, severity,
        stops,
      };
    })));

    return {
      subsidiary: { id: subsidiaryId, name: sub?.name ?? null, lat: base?.lat ?? null, lng: base?.lng ?? null },
      date, generatedAt: new Date(now).toISOString(), priority,
      routes: routes.filter(Boolean),
    };
  }

  /** Feed de actividad incremental: solo lo posterior a `since`. */
  /**
   * Resultados finales que FedEx ya reporta EN VIVO pero que todavía no están en
   * shipment_status (la BD se llena con la sincronización): sin esto el feed se
   * queda callado mientras el tablero ya muestra la entrega o el DEX. Usa la
   * misma caché de 75 s de getLiveRouteStatus que el tablero.
   */
  private async liveFinalEvents(list: { id: string; startTime?: any; createdAt: any }[]): Promise<LiveV2Event[]> {
    const limit = pLimit(3);
    const out = await Promise.all(list.map((d) => limit(async () => {
      const live: any = await this.monitoring.getLiveRouteStatus(d.id).catch(() => null);
      if (!live) return [];
      const startAt = new Date(live.startTime || live.createdAt).getTime();
      const evs: LiveV2Event[] = [];
      for (const st of live.stops ?? []) {
        for (const p of st.packages ?? []) {
          if (!p.fedexStatus) continue;
          const r = resolvePackage(p, startAt);
          if (!FINAL.has(r.status) || !r.statusAt) continue;
          evs.push({
            id: eventKey(d.id, p.trackingNumber, r.status), at: r.statusAt, status: r.status, exceptionCode: r.exceptionCode,
            dispatchId: d.id, trackingNumber: p.trackingNumber, isCharge: !!p.isCharge,
            recipientName: st.recipientName ?? null, recipientAddress: st.recipientAddress ?? null, stopKey: st.stopKey,
          });
        }
      }
      return evs;
    })));
    return out.flat();
  }

  async getEvents(subsidiaryId: string, date: string, since?: string) {
    const list = await this.dispatches.findBySubsidiaryAndDate(subsidiaryId, date);
    const dayStart = this.dayStart(date);
    const sinceDate = since && !isNaN(Date.parse(since)) && Date.parse(since) > dayStart.getTime() ? new Date(since) : dayStart;
    const startById = new Map(list.map((d) => [d.id, new Date(d.startTime || d.createdAt).getTime()]));
    const ids = list.map((d) => d.id);
    const [dbEvents, liveEvents, contacts] = await Promise.all([
      this.fetchFinalEvents(ids, sinceDate),
      this.liveFinalEvents(list),
      this.fetchContacts(ids, sinceDate),
    ]);
    // BD primero (misma clave → gana la BD); los de FedEx en vivo se mandan
    // completos aunque sean anteriores a `since` (llegan tarde): el cliente
    // descarta por id los que ya tiene.
    const byId = new Map<string, LiveV2Event>();
    for (const e of dbEvents) if (Date.parse(e.at) > sinceDate.getTime() || !since) byId.set(e.id, e);
    for (const e of liveEvents) if (!byId.has(e.id)) byId.set(e.id, e);
    const events = [...byId.values()]
      .filter((e) => Date.parse(e.at) >= (startById.get(e.dispatchId) ?? 0))
      .sort((x, y) => y.at.localeCompare(x.at));
    return { serverTime: new Date().toISOString(), events: events.slice(0, 300), contacts };
  }

}
