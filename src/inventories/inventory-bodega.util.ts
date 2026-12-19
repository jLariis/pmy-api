import { ShipmentStatusType } from '../common/enums/shipment-status-type.enum';
import { DEX_STATUSES } from './inventory-compare.util';

/**
 * Regla (aprobada 2026-12-18): lo que se cuenta en un inventario ESTÁ en bodega, así que al
 * guardarlo su estatus pasa a "En bodega". Excepciones:
 *  - conflict: el sistema dice que ya terminó (entregada / devuelta / a cargo de FedEx) pero está
 *    aquí. NO se cambia (igual que el desembarque) y queda marcada para revisión.
 *  - keep: ya está En bodega, o es Ocurre (ya significa "en bodega esperando que la recojan").
 *  - toBodega: todo lo demás (en ruta, DEX, pendiente, recibido…).
 */
export type InventoryStatusAction = 'toBodega' | 'keep' | 'conflict';
export type InventoryStatusFrom = 'ruta' | 'dex' | 'pendiente' | 'otro';

const CONFLICT = new Set<string>([
  ShipmentStatusType.ENTREGADO,
  ShipmentStatusType.ENTREGADO_EN_BODEGA,
  ShipmentStatusType.ENTREGADO_POR_FEDEX,
  ShipmentStatusType.DEVUELTO_A_FEDEX,
  ShipmentStatusType.RETORNO_ABANDONO_FEDEX,
  ShipmentStatusType.ACARGO_DE_FEDEX,
]);
const KEEP = new Set<string>([ShipmentStatusType.EN_BODEGA, ShipmentStatusType.ES_OCURRE]);
const ROUTE = new Set<string>([ShipmentStatusType.EN_RUTA, ShipmentStatusType.EN_TRANSITO]);

const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase();

export function inventoryStatusAction(status: string | null | undefined): InventoryStatusAction {
  const st = norm(status);
  if (CONFLICT.has(st)) return 'conflict';
  if (KEEP.has(st)) return 'keep';
  return 'toBodega';
}

/** De qué grupo venía un paquete que el inventario corrige (para el resumen "12 En ruta · 20 con DEX…"). */
export function inventoryStatusFrom(status: string | null | undefined): InventoryStatusFrom {
  const st = norm(status);
  if (ROUTE.has(st)) return 'ruta';
  if (DEX_STATUSES.has(st)) return 'dex';
  if (st === ShipmentStatusType.PENDIENTE) return 'pendiente';
  return 'otro';
}

export interface InventoryStatusSummary {
  /** Quedan En bodega después de guardar (las que ya estaban + las corregidas). */
  inBodega: number;
  /** Se corrigieron a En bodega, por de dónde venían. */
  corrected: number;
  correctedFrom: Record<InventoryStatusFrom, number>;
  /** El sistema dice que terminaron y están aquí: no se cambian. */
  conflicts: number;
  /** Otro movimiento real ocurrió después del conteo (inventario guardado tarde): no se tocan. */
  skippedLater: number;
}

export const emptyInventoryStatusSummary = (): InventoryStatusSummary => ({
  inBodega: 0,
  corrected: 0,
  correctedFrom: { ruta: 0, dex: 0, pendiente: 0, otro: 0 },
  conflicts: 0,
  skippedLater: 0,
});

/**
 * Decide qué pasa con cada paquete. `movedAfter` = ids con movimiento real posterior al conteo:
 * esos se respetan tal cual (no se corrige algo que ya siguió su camino).
 */
export function planInventoryStatus<T extends { id: string; status?: string | null }>(
  pkgs: T[],
  movedAfter: ReadonlySet<string> = new Set(),
): { toBodega: T[]; conflicts: T[]; summary: InventoryStatusSummary } {
  const summary = emptyInventoryStatusSummary();
  const toBodega: T[] = [];
  const conflicts: T[] = [];
  for (const p of pkgs) {
    const action = inventoryStatusAction(p.status);
    if (action === 'conflict') {
      conflicts.push(p);
      summary.conflicts++;
    } else if (action === 'keep') {
      if (norm(p.status) === ShipmentStatusType.EN_BODEGA) summary.inBodega++;
    } else if (movedAfter.has(String(p.id))) {
      summary.skippedLater++;
    } else {
      toBodega.push(p);
      summary.corrected++;
      summary.correctedFrom[inventoryStatusFrom(p.status)]++;
      summary.inBodega++;
    }
  }
  return { toBodega, conflicts, summary };
}

export function mergeStatusSummary(...parts: InventoryStatusSummary[]): InventoryStatusSummary {
  const out = emptyInventoryStatusSummary();
  for (const p of parts) {
    out.inBodega += p.inBodega;
    out.corrected += p.corrected;
    out.conflicts += p.conflicts;
    out.skippedLater += p.skippedLater;
    for (const k of Object.keys(out.correctedFrom) as InventoryStatusFrom[]) out.correctedFrom[k] += p.correctedFrom[k];
  }
  return out;
}
