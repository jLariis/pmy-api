import type { RequestType } from './request-rules.util';

/** Un registro de la guía en el sistema (paquete o pieza de carga F2). */
export interface GuideRecord {
  id: string;
  kind: 'shipment' | 'charge';
  status: string;
  createdAt: Date;
  subsidiaryId: string | null;
  dispatchId: string | null;
  /** Su salida a ruta sigue abierta (sin cierre). */
  dispatchOpen: boolean;
  /** Quién trae la salida (choferes); dos salidas del mismo chofer no son un conflicto. */
  driverKey?: string | null;
  /** Salida vieja que nadie cerró: no compite con una actual. */
  dispatchStale?: boolean;
}

export type Conflict = 'dos_rutas' | 'dos_sucursales';
export type Situation = 'atender' | 'revisar' | 'no_se_hace';

const DELIVERED = new Set(['entregado', 'entregado_por_fedex', 'entregado_en_bodega']);
const RETURNED = new Set(['devuelto_a_fedex', 'retorno_abandono_fedex']);

/** Regla del usuario: SOLO entregada o devuelta a FedEx deja de hacerse. */
export function stopReason(status: string | null | undefined): 'entregada' | 'devuelta' | null {
  const s = String(status ?? '').toLowerCase();
  return DELIVERED.has(s) ? 'entregada' : RETURNED.has(s) ? 'devuelta' : null;
}

/** Día local de Hermosillo (UTC−7 fijo). */
const localDay = (d: Date): string => new Date(d.getTime() - 7 * 3_600_000).toISOString().slice(0, 10);

/**
 * Registro vigente de una guía que puede estar varias veces en el sistema: solo cuenta el viaje
 * más reciente (el último día de alta); dentro de él gana el terminado y, si no, el que va en una
 * salida abierta. Dos salidas abiertas de choferes distintos o dos sucursales → lo decide una persona (`chosenId`).
 */
export function pickCurrent<T extends GuideRecord>(records: T[], chosenId?: string | null): { current: T | null; conflict: Conflict | null; candidates: T[] } {
  if (!records.length) return { current: null, conflict: null, candidates: [] };
  const sorted = [...records].sort((a, b) => +b.createdAt - +a.createdAt);
  const day = localDay(sorted[0].createdAt);
  const trip = sorted.filter((r) => localDay(r.createdAt) === day);

  const done = trip.filter((r) => stopReason(r.status));
  if (done.length) return { current: done.find((r) => r.dispatchId) ?? done[0], conflict: null, candidates: trip };

  const chosen = chosenId ? trip.find((r) => r.id === chosenId) : undefined;
  if (chosen) return { current: chosen, conflict: null, candidates: trip };

  const allOpen = trip.filter((r) => r.dispatchOpen);
  const fresh = allOpen.filter((r) => !r.dispatchStale);
  const open = fresh.length ? fresh : allOpen;
  const conflict: Conflict | null =
    new Set(open.map((r) => r.driverKey || r.dispatchId)).size > 1 ? 'dos_rutas' : new Set(trip.map((r) => r.subsidiaryId)).size > 1 ? 'dos_sucursales' : null;
  return { current: open[0] ?? trip[0], conflict, candidates: trip };
}

/** ¿La guía se atiende? FedEx y el sistema cuentan igual; un evento de FedEx anterior al viaje vigente no. */
export function decideGuide(i: {
  type: RequestType;
  current: GuideRecord | null;
  conflict: Conflict | null;
  fedex: { status: string | null; eventAt: Date | null } | null;
}): { situation: Situation; reason: string | null } {
  // POD no reconocido y referencias: que esté entregada es justo de lo que trata el correo.
  if (i.type === 'aclarar' || i.type === 'referencias') return { situation: 'atender', reason: null };

  const own = stopReason(i.current?.status);
  const old = !!i.fedex?.eventAt && !!i.current && localDay(i.fedex.eventAt) < localDay(i.current.createdAt);
  const fx = old ? null : stopReason(i.fedex?.status);
  if (own || fx) {
    const what = (own ?? fx) === 'entregada' ? 'Ya está entregada' : 'Ya se devolvió a FedEx';
    const where = own && fx ? '' : own ? ' (según el sistema)' : i.current ? ' según FedEx; el sistema aún no lo refleja' : ' según FedEx';
    return { situation: 'no_se_hace', reason: `${what}${where}` };
  }
  if (i.type === 'otro') return { situation: 'revisar', reason: 'Falta indicar qué piden' };
  if (i.conflict === 'dos_rutas') return { situation: 'revisar', reason: 'Está en rutas de dos choferes: elige cuál la trae' };
  if (i.conflict === 'dos_sucursales') return { situation: 'revisar', reason: 'Está en dos sucursales: elige cuál la tiene' };
  return { situation: 'atender', reason: i.current ? null : 'No está en el sistema' };
}

export const isMaxPriority = (type: RequestType, situation: Situation): boolean =>
  situation === 'atender' && (type === 'entregar' || type === 'regresar' || type === 'localizar');

export interface PriorityTotals { total: number; delivered: number; returned: number; onRoute: number; inWarehouse: number; review: number; notLocated: number }

/** Dónde va cada guía con prioridad máxima; cada una cuenta en un solo renglón. */
export function countPriority(rows: { situation: Situation; systemStatus: string | null; fedexStatus: string | null; dispatchId: string | null }[]): PriorityTotals {
  const t: PriorityTotals = { total: rows.length, delivered: 0, returned: 0, onRoute: 0, inWarehouse: 0, review: 0, notLocated: 0 };
  for (const g of rows) {
    if (g.situation === 'no_se_hace') t[(stopReason(g.systemStatus) ?? stopReason(g.fedexStatus)) === 'entregada' ? 'delivered' : 'returned']++;
    else if (g.situation === 'revisar') t.review++;
    else if (g.dispatchId) t.onRoute++;
    else if (/bodega/.test(g.systemStatus ?? '')) t.inWarehouse++;
    else t.notLocated++;
  }
  return t;
}

/** Una salida creada antes de ayer (Hermosillo) ya no está en la calle aunque nadie la cerrara. */
export const staleBefore = (now = Date.now()): Date => new Date(Date.parse(`${localDay(new Date(now - 86_400_000))}T00:00:00-07:00`));
