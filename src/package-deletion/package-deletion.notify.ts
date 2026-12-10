/**
 * Textos de la notificación "Paquetes eliminados" (puro, sin Nest, para probarlo solo).
 * Una notificación por eliminación para superadmins (todas las guías) y una por cada
 * sucursal afectada para sus admins (solo sus guías).
 */

export const DELETION_NOTICE_TYPE = 'operacion.paquetes_eliminados';
/** Cuántas guías se nombran en el texto antes de resumir con "y N más". */
const MAX_NAMED = 5;

export interface DeletedItem {
  trackingNumber: string;
  subsidiaryId: string | null;
  subsidiaryName: string | null;
  annulledAmount: number;
}

export interface DeletionNotice {
  title: string;
  body: string;
}

const money = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function noticeFor(items: DeletedItem[], actorName: string | undefined, reason: string): DeletionNotice {
  const n = items.length;
  const named = items.slice(0, MAX_NAMED).map((i) => i.trackingNumber).join(', ');
  const more = n > MAX_NAMED ? ` y ${n - MAX_NAMED} más` : '';
  const annulled = Math.round(items.reduce((s, i) => s + (i.annulledAmount || 0), 0) * 100) / 100;
  const parts = [`${actorName || 'Un superadmin'} eliminó ${named}${more}`];
  if (annulled > 0) parts.push(`ingreso ${money(annulled)} anulado`);
  parts.push(`Motivo: ${reason}`);
  return {
    title: `Se eliminaron ${n} registro${n === 1 ? '' : 's'}`,
    body: parts.join(' · ').slice(0, 1000),
  };
}

/** Agrupa lo eliminado por sucursal (las guías sin sucursal solo van a superadmins). */
export function bySubsidiary(items: DeletedItem[]): { subsidiaryId: string; items: DeletedItem[] }[] {
  const groups = new Map<string, DeletedItem[]>();
  for (const i of items) {
    if (!i.subsidiaryId) continue;
    groups.set(i.subsidiaryId, [...(groups.get(i.subsidiaryId) ?? []), i]);
  }
  return [...groups].map(([subsidiaryId, list]) => ({ subsidiaryId, items: list }));
}
