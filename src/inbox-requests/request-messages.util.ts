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

export type DriverType = 'entregar' | 'regresar' | 'localizar';

/** Mensajes al chofer; editables en Configuración → WhatsApp (whatsapp_templates, clave `solicitud_<tipo>`). */
export const DRIVER_TEMPLATES: Record<DriverType, { name: string; body: string }> = {
  entregar: {
    name: 'Solicitud: entregar con prioridad máxima',
    body: '🚨 *PRIORIDAD MÁXIMA* — entrega estas guías ANTES que las demás\n\n{guias}\n\n⏰ Antes del {limite}\n🚚 {ruta}\nSi no puedes entregar alguna, avisa a tu encargado de inmediato.',
  },
  regresar: {
    name: 'Solicitud: no entregar, regresar a bodega',
    body: '⛔ *NO ENTREGAR* — regresa estas guías a bodega\n\n{guias}\n\n⏰ Antes del {limite}\n🚚 {ruta}\nFedEx pidió su devolución. Entrégalas a tu encargado al llegar.',
  },
  localizar: {
    name: 'Solicitud: localizar guía',
    body: '🔎 *PRIORIDAD MÁXIMA* — FedEx pide saber dónde están estas guías\n\n{guias}\n\n⏰ Antes del {limite}\n🚚 {ruta}\nConfirma a tu encargado si las traes y, si ya las visitaste, haz su escaneo.',
  },
};

/** Un renglón con un dato que no existe no se manda. */
function renderLines(body: string, vars: Record<string, string>): string {
  return body
    .split(/\r?\n/)
    .filter((l) => !Object.keys(vars).some((k) => l.includes(`{${k}}`) && !vars[k]))
    .map((l) => l.replace(/\{(\w+)\}/g, (all, k) => vars[k] ?? all))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

export function buildDriverMessage(m: { type: DriverType; guides: MessageGuide[]; deadline: Date | null; routeName: string | null; vehicle: string | null; template?: string | null }): string {
  const guias = m.guides
    .map((g, i) => {
      const addr = [g.recipientAddress, g.recipientZip ? `CP ${g.recipientZip}` : null].filter(Boolean).join(', ');
      return [`${i + 1}) *${g.trackingNumber}*`, g.recipientName && `👤 ${g.recipientName}`, addr && `📍 ${addr}`].filter(Boolean).join('\n');
    })
    .join('\n');
  let body = m.template?.trim() || DRIVER_TEMPLATES[m.type].body;
  // Si al editar la plantilla se borró la lista, se agrega: sin guías el aviso no sirve.
  if (!body.includes('{guias}')) body += '\n\n{guias}';
  return renderLines(body, { guias, limite: m.deadline ? formatDeadline(m.deadline) : '', ruta: [m.routeName, m.vehicle].filter(Boolean).join(' · ') });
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
  /** En ruta, sin avisar todavía al chofer (avisos apagados o el tipo no lo lleva). */
  notNotified: string[];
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
    s.notNotified.length && `🚚 En ruta, chofer SIN avisar: ${list(s.notNotified)}`,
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
