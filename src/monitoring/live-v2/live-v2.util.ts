/**
 * Lógica pura de "Monitoreo en vivo v2" (torre de control + carriles).
 * Sin dependencias de Nest/TypeORM para poder probarla aislada.
 */

export const DELIVERED = new Set(['entregado', 'entregado_por_fedex', 'entregado_en_bodega']);
/** Motivos FedEx que resuelven la parada aunque no sea entrega (mismo criterio que el monitoreo de rutas). */
export const DEX = new Set([
  'rechazado', 'devuelto_a_fedex', 'retorno_abandono_fedex',
  'direccion_incorrecta', 'cliente_no_disponible', 'empresa_cerrada', 'cambio_fecha_solicitado', 'restriccion_seguridad_ubicacion',
]);
export const FINAL = new Set([...DELIVERED, ...DEX]);

export type StopState = 'done' | 'dex' | 'partial' | 'pending';
export type RoutePhase = 'notstarted' | 'route' | 'returning' | 'atbase' | 'closed';

const norm = (s: string) => String(s || '').toLowerCase();

/** Estado de una parada (remesa) a partir del estatus de sus guías. */
export function stopStateOf(statuses: string[]): StopState {
  if (!statuses.length) return 'pending';
  const s = statuses.map(norm);
  const delivered = s.filter((x) => DELIVERED.has(x)).length;
  const resolved = s.filter((x) => FINAL.has(x)).length;
  if (delivered === s.length) return 'done';
  if (resolved === s.length) return 'dex';
  if (resolved > 0) return 'partial';
  return 'pending';
}

/**
 * Hora de llegada a cada parada = primer evento final (entrega o DEX) desde la
 * salida de la ruta. Ordena el recorrido y pinta los puntos del carril.
 */
export function arrivalByStop(events: { stopKey: string; status: string; at: number }[], routeStartMs: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of events) {
    if (e.at < routeStartMs || !FINAL.has(norm(e.status))) continue;
    const prev = out.get(e.stopKey);
    if (prev === undefined || e.at < prev) out.set(e.stopKey, e.at);
  }
  return out;
}

export interface LatLng { lat: number; lng: number }

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Minutos de regreso a bodega: distancia en línea recta × 1.3 (factor de calle) a 40 km/h. */
export function estimateReturnMinutes(km: number): number {
  return Math.round((km * 1.3) / 40 * 60);
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/**
 * Descarta coordenadas fuera de zona: más de `maxKm` de la mediana de las
 * paradas de SU MISMA ruta (referencia por datos, sin radio fijo por sucursal).
 * Corrige geocodificaciones reales malas (Villa Juárez → Cancún, etc.).
 */
export function filterOutlierCoords<T extends { lat: number | null; lng: number | null }>(points: T[], maxKm: number): (T & { outOfZone: boolean })[] {
  const valid = points.filter((p) => p.lat != null && p.lng != null) as (T & LatLng)[];
  if (valid.length < 3) return points.map((p) => ({ ...p, outOfZone: false }));
  const center = { lat: median(valid.map((p) => p.lat)), lng: median(valid.map((p) => p.lng)) };
  return points.map((p) => {
    if (p.lat == null || p.lng == null) return { ...p, outOfZone: false };
    const far = haversineKm(center, { lat: p.lat, lng: p.lng }) > maxKm;
    return far ? { ...p, lat: null, lng: null, outOfZone: true } : { ...p, outOfZone: false };
  });
}

export interface PhaseInput {
  now: number;
  startAt: number;
  /** RouteClosure.closeDate — fin oficial de la ruta. */
  closeAt: number | null;
  pendingStops: number;
  lastArrivalAt: number | null;
  lastActivityAt: number | null;
  pacePerHour: number | null;
  returnMinutes: number;
}

const MIN = 60_000;
const UNLOAD_MARGIN_MIN = 15; // descarga/cierre en bodega
const LEAVE_LAST_STOP_MIN = 10; // salida de la última parada

/** Fase de la ruta. Regla de negocio: la ruta TERMINA con su cierre, no con la última entrega. */
export function routePhase(i: PhaseInput): { phase: RoutePhase; closeEta: number | null; idleMinutes: number; minutesWithoutClosure: number | null } {
  const idleMinutes = Math.max(0, Math.round((i.now - (i.lastActivityAt ?? i.startAt)) / MIN));
  if (i.closeAt && i.closeAt <= i.now) return { phase: 'closed', closeEta: i.closeAt, idleMinutes, minutesWithoutClosure: null };
  if (i.now < i.startAt) return { phase: 'notstarted', closeEta: null, idleMinutes: 0, minutesWithoutClosure: null };
  if (i.pendingStops > 0) {
    const closeEta = i.pacePerHour && i.pacePerHour > 0
      ? i.now + (i.pendingStops / i.pacePerHour) * 60 * MIN + (i.returnMinutes + UNLOAD_MARGIN_MIN) * MIN
      : null;
    return { phase: 'route', closeEta, idleMinutes, minutesWithoutClosure: null };
  }
  const last = i.lastArrivalAt ?? i.startAt;
  const arriveBase = last + (LEAVE_LAST_STOP_MIN + i.returnMinutes) * MIN;
  if (i.now < arriveBase) return { phase: 'returning', closeEta: arriveBase + UNLOAD_MARGIN_MIN * MIN, idleMinutes, minutesWithoutClosure: null };
  return { phase: 'atbase', closeEta: null, idleMinutes, minutesWithoutClosure: Math.round((i.now - last) / MIN) };
}

/**
 * Ritmo del chofer: paradas por hora entre la primera y la última llegada.
 * No se mide hasta "ahora" para no castigarlo por un día ya terminado.
 * null con menos de 2 llegadas o menos de 15 min de trabajo.
 */
export function paceStopsPerHour(arrivalsMs: number[]): number | null {
  if (arrivalsMs.length < 2) return null;
  const hrs = (Math.max(...arrivalsMs) - Math.min(...arrivalsMs)) / 3_600_000;
  if (hrs < 0.25) return null;
  return Math.round(((arrivalsMs.length - 1) / hrs) * 10) / 10;
}

/** Resultado final ya guardado en shipment_status (entrega/DEX) de una guía. */
export interface DbFinal { status: string; at: string; exceptionCode: string | null }

export interface ResolvedPackage {
  /** Estatus que cuenta PARA ESTA RUTA (un DEX de un intento anterior no cuenta). */
  status: string;
  statusAt: string | null;
  /** Código FedEx del DEX (08, 03…); null si no es DEX o no se conoce. */
  exceptionCode: string | null;
  /** Resultado de un intento ANTERIOR a esta salida (guía que se volvió a mandar). */
  previous: { status: string; exceptionCode: string | null; at: string } | null;
}

const cleanCode = (c: string | null | undefined) => {
  const v = String(c ?? '').trim();
  return v ? v : null;
};

/**
 * Estatus de una guía para la ruta de hoy. FedEx (en vivo) manda sobre la BD;
 * pero si ese resultado final es de ANTES de que saliera la ruta, es de un
 * intento anterior (rezago que se volvió a mandar): para esta ruta sigue en
 * ruta, y el intento anterior se guarda en `previous`.
 */
export function resolvePackage(
  p: { status: string | null; fedexStatus: string | null; fedexExceptionCode?: string | null; lastScanAt: string | null },
  startAt: number,
  dbFinal?: DbFinal | null,
): ResolvedPackage {
  const candidate = norm(p.fedexStatus || p.status || '');
  const fromDb = dbFinal && norm(dbFinal.status) === candidate ? dbFinal : null;
  const at = fromDb?.at ?? p.lastScanAt ?? null;
  const code = cleanCode(fromDb?.exceptionCode) ?? cleanCode(p.fedexExceptionCode);

  if (FINAL.has(candidate) && at && Date.parse(at) < startAt) {
    const db = norm(p.status || '');
    return {
      status: !db || FINAL.has(db) ? 'en_ruta' : db,
      statusAt: null,
      exceptionCode: null,
      previous: { status: candidate, exceptionCode: DEX.has(candidate) ? code : null, at },
    };
  }
  return {
    status: candidate || 'desconocido',
    statusAt: at,
    exceptionCode: DEX.has(candidate) ? code : null,
    previous: null,
  };
}

/** Id estable de un evento final: el mismo venga de la BD o de FedEx en vivo (así no se duplica). */
export const eventKey = (dispatchId: string, trackingNumber: string, status: string) =>
  `${dispatchId}:${trackingNumber}:${norm(status)}`;
