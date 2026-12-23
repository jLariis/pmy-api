import { systemStatusLabel } from 'src/consolidador/logic/status-labels.util';
import { pieceKey } from './package-dossier.util';

/**
 * Piezas puras del reporte "Estatus de guías": qué registro manda cuando una guía tiene varios y
 * qué hay que revisar de ella. Sin BD para poder probarlas.
 */

export const GUIDE_STATUS_MAX = 1000;

export type GuideAlert = 'no_encontrada' | 'reentregada' | 'ruta_otro_dia' | 'piezas' | 'sin_movimientos' | 'baja';

export interface GuideEvent {
  date: Date;
  code: string | null;
  notes: string | null;
}

export interface GuideRecord {
  id: string;
  kind: 'shipment' | 'charge';
  trackingNumber: string;
  dhlUniqueId: string | null;
  shipmentType: string;
  status: string;
  active: boolean;
  consolidatedId: string | null;
  chargeId: string | null;
  createdAt: Date;
}

const HERMOSILLO_MS = -7 * 3600 * 1000;
export const hermosilloDay = (d: Date): string => new Date(d.getTime() + HERMOSILLO_MS).toISOString().slice(0, 10);

/** Limpia la lista pegada: sin espacios, en mayúsculas, sin repetidas y en el orden en que venía. */
export function normalizeGuideList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((t) => `${t ?? ''}`.replace(/\s+/g, '').toUpperCase()).filter(Boolean))];
}

export const isDhlPieceId = (query: string): boolean => /^J?JD/.test(query);

/** Paquetería por la forma del número, para las guías que no están en el sistema. */
export const guessCarrier = (query: string): 'dhl' | 'fedex' => (isDhlPieceId(query) || /^\d{10}$/.test(query) ? 'dhl' : 'fedex');

/** Quita folios e identificadores internos de la nota y escribe el estatus anterior como se lee en pantalla. */
export const cleanNote = (notes?: string | null): string | null =>
  (notes ?? '').replace(/\s*\((?:Folio|Cons)[^)]*\)/gi, '').replace(/\s*Folio Inv: \S+/gi, '')
    .replace(/ en sucursal: [0-9a-f-]{36}/gi, '')
    .replace(/\(estaba: (\w+)\)/gi, (_, status) => `(estaba: ${systemStatusLabel(status)})`)
    .trim() || null;

/** El evento más nuevo; a igual hora gana el que se registró después. */
export function latestEvent<T extends { date: Date; createdAt?: Date | null }>(events: T[]): T | null {
  return events.reduce<T | null>((best, e) => {
    if (!best) return e;
    const diff = e.date.getTime() - best.date.getTime();
    if (diff !== 0) return diff > 0 ? e : best;
    return (e.createdAt?.getTime() ?? 0) > (best.createdAt?.getTime() ?? 0) ? e : best;
  }, null);
}

export interface ResolvedGuide<T extends GuideRecord> {
  /** Registro que manda: el del último viaje de la guía con el movimiento más nuevo. */
  record: T;
  /** Registros del mismo viaje (piezas DHL). */
  siblings: T[];
  alerts: GuideAlert[];
}

/**
 * Una guía puede tener varios registros: piezas DHL del mismo consolidado o cargas repetidas en el
 * tiempo. Manda el viaje más reciente; los dados de baja solo cuentan si no hay otro.
 */
export function resolveGuide<T extends GuideRecord>(
  records: T[],
  lastEventById: Map<string, GuideEvent>,
  now: Date = new Date(),
): ResolvedGuide<T> | null {
  if (!records.length) return null;
  const alive = records.filter((r) => r.active);
  const pool = [...(alive.length ? alive : records)].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const tripKey = (r: T) => r.consolidatedId ?? r.chargeId ?? r.id;
  const siblings = pool.filter((r) => tripKey(r) === tripKey(pool[0]));
  const previous = pool.filter((r) => !siblings.includes(r));
  const lastTime = (r: T) => lastEventById.get(r.id)?.date.getTime() ?? 0;
  const record = siblings.reduce((best, r) => (lastTime(r) > lastTime(best) ? r : best));
  const last = lastEventById.get(record.id);

  const alerts: GuideAlert[] = [];
  if (!alive.length) alerts.push('baja');
  if (record.status !== 'entregado' && previous.some((r) => r.status === 'entregado')) alerts.push('reentregada');
  if (record.status === 'en_ruta' && last && hermosilloDay(last.date) < hermosilloDay(now)) alerts.push('ruta_otro_dia');
  if (new Set(siblings.map((r) => r.status)).size > 1) alerts.push('piezas');
  if (!last && record.status === 'pendiente') alerts.push('sin_movimientos');

  return { record, siblings, alerts };
}

/** Registros que corresponden a lo que se pegó: la guía completa o solo la pieza DHL (JD). */
export function recordsForQuery<T extends GuideRecord>(query: string, variants: string[], records: T[]): T[] {
  return isDhlPieceId(query)
    ? records.filter((r) => variants.includes(pieceKey(r).toUpperCase()))
    : records.filter((r) => r.trackingNumber.toUpperCase() === query);
}
