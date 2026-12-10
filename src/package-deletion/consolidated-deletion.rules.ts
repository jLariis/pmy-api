/**
 * Reglas PURAS del borrado definitivo de un consolidado: qué bloquea, qué avisa y el resumen
 * en llano. El servicio (consolidated-deletion.service.ts) junta los conteos y ejecuta.
 */

/** Conteos de lo que cuelga del consolidado (lo que se borra, se anula o bloquea). */
export interface ConsolidatedDeletionCounts {
  shipments: number;
  chargeShipments: number;
  charges: number;
  /** Eventos de estatus de sus guías. */
  events: number;
  inventories: number;
  /** Guías que aparecen en alguna salida a ruta. */
  dispatched: number;
  /** Ingresos activos que se anulan. */
  incomes: number;
  annulledAmount: number;
  /** Devoluciones sin deshacer: bloquean. */
  activeDevolutions: number;
  /** Filas de otras tablas que también se borran (pagos, cierres, traspasos…). */
  others: number;
}

/** Motivo por el que no se puede borrar, o null. */
export function consolidatedBlockReason(c: Pick<ConsolidatedDeletionCounts, 'activeDevolutions'>): string | null {
  const n = c.activeDevolutions;
  if (!n) return null;
  return `${n === 1 ? 'Una guía tiene una devolución activa' : `${n} guías tienen una devolución activa`}. Deshazla${n === 1 ? '' : 's'} primero desde Devoluciones.`;
}

/** Avisos que no bloquean (se muestran al pedir, autorizar y purgar). */
export function consolidatedWarnings(c: Pick<ConsolidatedDeletionCounts, 'dispatched'>): string[] {
  const n = c.dispatched;
  if (!n) return [];
  return [`${n} ${n === 1 ? 'guía salió' : 'guías salieron'} a ruta: se ${n === 1 ? 'quita' : 'quitan'} de esa salida.`];
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('es-MX')} ${n === 1 ? one : many}`;

/** "Se borra": renglones en llano para el diálogo. */
export function deletedLines(c: ConsolidatedDeletionCounts): string[] {
  const lines = ['El consolidado'];
  if (c.shipments) lines.push(`${plural(c.shipments, 'guía', 'guías')}${c.events ? ` y sus ${plural(c.events, 'evento', 'eventos')}` : ''}`);
  if (c.chargeShipments) lines.push(plural(c.chargeShipments, 'guía de carga', 'guías de carga'));
  if (c.charges) lines.push(plural(c.charges, 'carga', 'cargas'));
  if (c.inventories) lines.push(`${plural(c.inventories, 'renglón', 'renglones')} de inventario`);
  if (c.dispatched) lines.push(`${plural(c.dispatched, 'guía', 'guías')} en salidas a ruta`);
  if (c.others) lines.push(`${plural(c.others, 'registro más', 'registros más')} (pagos, cierres, traspasos…)`);
  return lines;
}

/** "Se conserva": renglones en llano para el diálogo. */
export function keptLines(c: Pick<ConsolidatedDeletionCounts, 'incomes'>): string[] {
  const lines: string[] = [];
  if (c.incomes) lines.push(`${plural(c.incomes, 'ingreso', 'ingresos')} (anulados)`);
  lines.push('Copia completa en el Historial', 'Registro en Auditoría');
  return lines;
}

/** Resumen corto para Historial, Auditoría y campana: "351 guías · 63 ingresos anulados ($7,686.00)". */
export function describeConsolidatedDeletion(c: ConsolidatedDeletionCounts): string {
  const parts: string[] = [];
  if (c.shipments) parts.push(plural(c.shipments, 'guía', 'guías'));
  if (c.chargeShipments) parts.push(plural(c.chargeShipments, 'guía de carga', 'guías de carga'));
  if (c.incomes) {
    const amount = c.annulledAmount.toLocaleString('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 2 });
    parts.push(`${plural(c.incomes, 'ingreso anulado', 'ingresos anulados')} (${amount})`);
  }
  return parts.length ? parts.join(' · ') : 'Sin guías';
}

/** Parte una lista en trozos para `IN (?)` (consolidados de cientos de guías). */
export function chunk<T>(xs: T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

// ───────────── Devoluciones activas: se mueven o se borran (se resuelven en la misma pantalla) ─────────────

/** Consolidado activo donde vive hoy la guía de una devolución (a donde se puede mover). */
export interface DevolutionDestination {
  consolidatedId: string;
  consNumber: string;
  date: string | null;
  subsidiaryId: string | null;
  kind: 'shipment' | 'charge_shipment';
  packageId: string;
}

export interface ActiveDevolution {
  id: string;
  trackingNumber: string;
  date: string | null;
  reason: string | null;
  options: DevolutionDestination[];
  /** consolidatedId sugerido (null = la guía ya no existe en ningún activo: solo se puede borrar). */
  suggested: string | null;
}

export type DevolutionResolution = { action: 'move'; consolidatedId: string } | { action: 'delete' };

const norm = (s: string | null | undefined) => String(s ?? '').trim().toUpperCase();

/** Sugerencia: el activo con el mismo número; si no hay, el más reciente donde esté la guía. */
export function suggestDestination(consNumber: string, options: DevolutionDestination[]): string | null {
  if (!options.length) return null;
  const same = options.find((o) => norm(o.consNumber) === norm(consNumber));
  if (same) return same.consolidatedId;
  return [...options].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))[0].consolidatedId;
}

/**
 * Valida lo que eligió el usuario: cada devolución activa debe estar resuelta, y "mover" solo a un
 * consolidado donde viva la guía. Devuelve el mensaje de error o null.
 */
export function resolutionError(devolutions: ActiveDevolution[], resolutions: Record<string, DevolutionResolution> = {}): string | null {
  const pending = devolutions.filter((d) => !resolutions[d.id]);
  if (pending.length) {
    const n = pending.length;
    return `${n === 1 ? 'Falta decidir qué pasa con 1 devolución activa' : `Falta decidir qué pasa con ${n} devoluciones activas`} (moverla${n === 1 ? '' : 's'} o borrarla${n === 1 ? '' : 's'}).`;
  }
  for (const d of devolutions) {
    const r = resolutions[d.id];
    if (r.action === 'move' && !d.options.some((o) => o.consolidatedId === r.consolidatedId)) {
      return `La guía ${d.trackingNumber} no está en el consolidado elegido; elige otro o bórrala.`;
    }
  }
  return null;
}

/** Lo sugerido para todas (lo que se aplica con "Aplicar" sin cambiar nada). */
export function suggestedResolutions(devolutions: ActiveDevolution[]): Record<string, DevolutionResolution> {
  return Object.fromEntries(
    devolutions.map((d) => [d.id, d.suggested ? { action: 'move', consolidatedId: d.suggested } : { action: 'delete' }] as const),
  );
}
