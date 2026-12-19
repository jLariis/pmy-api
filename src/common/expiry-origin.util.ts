import { herDay } from './ld-rule.util';

/**
 * ¿De quién es el vencimiento? Compara el día (hora Hermosillo) en que NOS DIERON el paquete
 * (`receivedAt`) con su día de vencimiento (`commitDateTime`):
 *
 *   llego_vencido   nos lo dieron después de su día de vencimiento → responsable FedEx/DHL
 *   se_nos_vencio   llegó a tiempo y pasó su día de vencimiento con nosotros (o se entregó tarde)
 *   vence_hoy       sigue a tiempo, pero hoy es su día de vencimiento
 *   a_tiempo        vence después (o se entregó a tiempo)
 *   sin_dato        sin fecha de vencimiento o sin fecha de recepción: no se puede decir
 *
 * `asOf` es el momento que se juzga: en un inventario, la fecha del inventario (la foto de ese
 * momento); en pantallas en vivo, ahora. Si el paquete ya se entregó, cuenta el día de entrega.
 * Llegar EL MISMO día del vencimiento no es "llegó vencido": cuenta como vence hoy.
 * Misma regla en el front: app-pmy/lib/expiry-origin.ts.
 */
export type ExpiryOrigin = 'llego_vencido' | 'se_nos_vencio' | 'vence_hoy' | 'a_tiempo' | 'sin_dato';

export interface ExpiryOriginInput {
  commitDateTime?: Date | string | null;
  receivedAt?: Date | string | null;
  /** Si ya se entregó: cuándo. */
  deliveredAt?: Date | string | null;
}

const valid = (x: Date | string | null | undefined): x is Date | string => !!x && !Number.isNaN(new Date(x).getTime());

export function expiryOrigin(p: ExpiryOriginInput, asOf: Date | string = new Date()): ExpiryOrigin {
  if (!valid(p.commitDateTime) || !valid(p.receivedAt)) return 'sin_dato';
  const due = herDay(p.commitDateTime);
  if (herDay(p.receivedAt) > due) return 'llego_vencido';
  const judged = herDay(valid(p.deliveredAt) ? p.deliveredAt : asOf);
  if (judged > due) return 'se_nos_vencio';
  if (judged === due && !valid(p.deliveredAt)) return 'vence_hoy';
  return 'a_tiempo';
}

export interface ExpirySummary {
  receivedLate: number;
  expiredWithUs: number;
  dueToday: number;
}

export const emptyExpirySummary = (): ExpirySummary => ({ receivedLate: 0, expiredWithUs: 0, dueToday: 0 });

/** Cuenta por responsable (historial de inventarios). */
export function summarizeExpiry(pkgs: ExpiryOriginInput[], asOf: Date | string): ExpirySummary {
  const out = emptyExpirySummary();
  for (const p of pkgs) {
    const o = expiryOrigin(p, asOf);
    if (o === 'llego_vencido') out.receivedLate++;
    else if (o === 'se_nos_vencio') out.expiredWithUs++;
    else if (o === 'vence_hoy') out.dueToday++;
  }
  return out;
}

/** De dónde sale `receivedAt` (lo más confiable primero). */
export type ReceivedSource = 'desembarque' | 'inventario' | 'estatus' | 'consolidado';

/**
 * SQL (MySQL) que marca la PRIMERA recepción: solo escribe donde `receivedAt` sigue vacío.
 * `table` = 'shipment' | 'charge_shipment'.
 */
export function markReceivedSql(table: 'shipment' | 'charge_shipment', count: number): string {
  return `UPDATE \`${table}\` SET receivedAt = ?, receivedSource = ? WHERE receivedAt IS NULL AND id IN (${Array(count).fill('?').join(',')})`;
}
