import { RequestType } from './request-rules.util';

/** Número de México para WhatsApp (52 + 10 dígitos) o null si no sirve. */
export function toWhatsappNumber(raw: string | null | undefined): string | null {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('521')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
  return d.length === 10 && !/^(\d)\1{9}$/.test(d) ? `52${d}` : null;
}

export function formatDeadline(d: Date): string {
  const l = new Date(d.getTime() - 7 * 3_600_000).toISOString();
  return `${l.slice(8, 10)}/${l.slice(5, 7)} ${l.slice(11, 16)}`;
}

export interface MessageGuide {
  trackingNumber: string;
  recipientName: string | null;
  recipientAddress: string | null;
  recipientZip: string | null;
}

const DRIVER_COPY: Record<'entregar' | 'regresar' | 'localizar', { head: string; foot: string }> = {
  entregar: { head: '🚨 *PRIORIDAD MÁXIMA* — entrega estas guías ANTES que las demás', foot: 'Si no puedes entregar alguna, avisa a tu encargado de inmediato.' },
  regresar: { head: '⛔ *NO ENTREGAR* — regresa estas guías a bodega', foot: 'FedEx pidió su devolución. Entrégalas a tu encargado al llegar.' },
  localizar: { head: '🔎 *PRIORIDAD MÁXIMA* — FedEx pide saber dónde están estas guías', foot: 'Confirma a tu encargado si las traes y, si ya las visitaste, haz su escaneo.' },
};

export function buildDriverMessage(m: { type: keyof typeof DRIVER_COPY; guides: MessageGuide[]; deadline: Date | null; routeName: string | null; vehicle: string | null }): string {
  const c = DRIVER_COPY[m.type];
  const lines = m.guides.map((g, i) => {
    const addr = [g.recipientAddress, g.recipientZip ? `CP ${g.recipientZip}` : null].filter(Boolean).join(', ');
    return [`${i + 1}) *${g.trackingNumber}*`, g.recipientName && `👤 ${g.recipientName}`, addr && `📍 ${addr}`].filter(Boolean).join('\n');
  });
  const route = [m.routeName, m.vehicle].filter(Boolean).join(' · ');
  return [c.head, '', ...lines, '', m.deadline && `⏰ Antes del ${formatDeadline(m.deadline)}`, route && `🚚 ${route}`, c.foot].filter((x): x is string => typeof x === 'string').join('\n').replace(/\n{3,}/g, '\n\n');
}

const ASK: Record<RequestType, string> = {
  entregar: 'entregar con prioridad', regresar: 'regresar a bodega, sin entregar', localizar: 'localizar y actualizar',
  aclarar: 'aclarar una entrega no reconocida', referencias: 'dar referencias del domicilio', otro: 'revisar qué piden',
};

export interface ManagerSummary {
  subsidiaryName: string; subject: string; type: RequestType; total: number; deadline: Date | null; link: string;
  notified: { driver: string; count: number }[];
  /** En ruta con chofer sin teléfono válido. */
  noPhone: string[];
  /** Guías que aún no salen a ruta. */
  waiting: string[];
  missing: string[]; review: string[]; stopped: number;
  /** Van en una salida de días anteriores que nunca se cerró. */
  staleRoute: string[];
}

const list = (xs: string[], max = 10) => xs.slice(0, max).join(', ') + (xs.length > max ? ` y ${xs.length - max} más` : '');

export function buildManagerMessage(s: ManagerSummary): string {
  const n = s.notified.reduce((a, x) => a + x.count, 0);
  const facts = [
    n && `✅ ${n} en ruta, chofer ya avisado (${s.notified.map((x) => x.driver).join(', ')})`,
    s.noPhone.length && `📞 En ruta, chofer SIN teléfono, hay que llamarle: ${list(s.noPhone)}`,
    s.staleRoute.length && `🕒 En una salida vieja sin cerrar: ${list(s.staleRoute)}`,
    s.waiting.length && `📦 Aún no salen a ruta: ${list(s.waiting)}`,
    s.missing.length && `❓ No están en el sistema: ${list(s.missing)}`,
    s.review.length && `⚠️ Por revisar: ${list(s.review)}`,
    s.stopped && `☑️ ${s.stopped} ya no se hacen (entregadas o devueltas a FedEx)`,
  ].filter(Boolean) as string[];
  return [
    `📩 *Llegó un correo prioritario* — ${s.subsidiaryName}`,
    `Asunto: ${s.subject}`,
    `Piden: ${ASK[s.type]} · ${s.total} guía(s)${s.deadline ? ` · responder antes del ${formatDeadline(s.deadline)}` : ''}`,
    '', ...facts, '',
    'Por favor estén al pendiente.',
    'Revisar: Correos → Bandeja → Solicitudes', s.link,
  ].join('\n');
}

export function buildFollowUpMessage(m: { subsidiaryName: string; subject: string; kind: 'dex' | 'limite'; guides: string[]; deadline: Date | null; link: string }): string {
  const head = m.kind === 'dex' ? '⚠️ *Guía prioritaria no entregada (DEX)*' : `⏰ *Se acerca el límite para responder*${m.deadline ? ` (${formatDeadline(m.deadline)})` : ''}`;
  return [`${head} — ${m.subsidiaryName}`, `Asunto: ${m.subject}`, `Guías: ${list(m.guides)}`, m.link].join('\n');
}
