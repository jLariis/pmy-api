import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { DateTime } from 'luxon';
import pLimit from 'p-limit';
import { Subsidiary } from 'src/entities';
import { GeocodeService } from 'src/geocode/geocode.service';
import { PackageDispatchService } from 'src/package-dispatch/package-dispatch.service';
import { MonitoringService, stopKeyOf } from '../monitoring.service';
import {
  FINAL, DEX, DELIVERED, arrivalByStop, paceStopsPerHour, filterOutlierCoords, haversineKm, estimateReturnMinutes, routePhase, stopStateOf, LatLng,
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
  ) {}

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
      id: String(r.id), at: new Date(r.at).toISOString(), status: String(r.status), exceptionCode: r.exceptionCode || null,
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

  async getBoard(subsidiaryId: string, date: string) {
    const now = Date.now();
    const sub = await this.subsidiaries.findOne({ where: { id: subsidiaryId } });
    const base: LatLng | null = sub?.latitude != null && sub?.longitude != null ? { lat: Number(sub.latitude), lng: Number(sub.longitude) } : null;
    const list = await this.dispatches.findBySubsidiaryAndDate(subsidiaryId, date);
    const events = await this.fetchFinalEvents(list.map((d) => d.id), this.dayStart(date));
    const limit = pLimit(3);

    const routes = await Promise.all(list.map((d) => limit(async () => {
      const live: any = await this.monitoring.getLiveRouteStatus(d.id).catch((e) => {
        this.logger.warn(`live-v2: ruta ${d.id} sin estatus: ${e?.message}`);
        return null;
      });
      if (!live) return null;
      const startAt = new Date(live.startTime || live.createdAt).getTime();
      const evs = events.filter((e) => e.dispatchId === d.id);
      const arrivals = arrivalByStop(evs.map((e) => ({ stopKey: e.stopKey, status: e.status, at: Date.parse(e.at) })), startAt);
      const lastFinalByTn = new Map<string, string>();
      for (const e of evs) lastFinalByTn.set(e.trackingNumber, e.at);
      const coords = this.stopCoords(d.id, live.stops);
      const dayEnd = DateTime.fromISO(date, { zone: TZ }).endOf('day').toMillis();

      let stops = live.stops.map((s: any) => {
        const pkgs = s.packages.map((p: any) => {
          const status = String(p.fedexStatus || p.status || '').toLowerCase();
          return {
            trackingNumber: p.trackingNumber, status, isCharge: p.isCharge,
            statusAt: lastFinalByTn.get(p.trackingNumber) ?? p.lastScanAt ?? null,
            commitDateTime: p.commitDateTime, payment: p.payment,
          };
        });
        const state = stopStateOf(pkgs.map((p: any) => p.status));
        // Si FedEx ya lo reporta resuelto pero aún no está en shipment_status, cae al último escaneo.
        const arr = arrivals.get(s.stopKey) ?? (state !== 'pending' && s.lastScanAt ? Date.parse(s.lastScanAt) : null);
        const c = coords.get(s.stopKey);
        return {
          stopKey: s.stopKey, recipientName: s.recipientName, recipientAddress: s.recipientAddress, recipientZip: s.recipientZip,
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
      return {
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
          dueToday: allPk.filter((p: any) => !FINAL.has(p.status) && p.commitDateTime && Date.parse(p.commitDateTime) <= dayEnd).length,
          paymentsPendingTotal: live.analysis.paymentsPendingTotal ?? 0,
        },
        stops,
      };
    })));

    return {
      subsidiary: { id: subsidiaryId, name: sub?.name ?? null, lat: base?.lat ?? null, lng: base?.lng ?? null },
      date, generatedAt: new Date(now).toISOString(),
      routes: routes.filter(Boolean),
    };
  }

  /** Feed de actividad incremental: solo lo posterior a `since`. */
  async getEvents(subsidiaryId: string, date: string, since?: string) {
    const list = await this.dispatches.findBySubsidiaryAndDate(subsidiaryId, date);
    const dayStart = this.dayStart(date);
    const sinceDate = since && !isNaN(Date.parse(since)) && Date.parse(since) > dayStart.getTime() ? new Date(since) : dayStart;
    const createdById = new Map(list.map((d) => [d.id, new Date(d.startTime || d.createdAt).getTime()]));
    const events = (await this.fetchFinalEvents(list.map((d) => d.id), sinceDate))
      .filter((e) => Date.parse(e.at) > sinceDate.getTime() || !since)
      .filter((e) => Date.parse(e.at) >= (createdById.get(e.dispatchId) ?? 0));
    return { serverTime: new Date().toISOString(), events: events.reverse().slice(0, 300) };
  }
}
