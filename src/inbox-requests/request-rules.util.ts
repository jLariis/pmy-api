import { normalize } from '../inbox/text-normalize.util';

/**
 * Reglas puras de las solicitudes de la Bandeja: qué pide un correo, qué guías menciona y
 * hasta cuándo hay que responder. Sin BD ni red.
 */
export type RequestType = 'entregar' | 'regresar' | 'localizar' | 'aclarar' | 'referencias' | 'otro';
export const REQUEST_TYPES: RequestType[] = ['entregar', 'regresar', 'localizar', 'aclarar', 'referencias', 'otro'];

export const TYPE_LABEL: Record<RequestType, string> = {
  entregar: 'Entregar ya',
  regresar: 'Regresar, no entregar',
  localizar: 'Localizar guía',
  aclarar: 'Aclarar entrega',
  referencias: 'Dar referencias',
  otro: 'Sin clasificar',
};

export interface RequestRule {
  type: Exclude<RequestType, 'otro'>;
  /** Frases que se buscan en el asunto (sin acentos ni mayúsculas). */
  phrases: string[];
}

/** ¿El remitente está en la lista de correos o dominios propios autorizados a reenviar? */
export function isAuthorizedForwarder(address: string, forwarders: string[]): boolean {
  const a = (address ?? '').trim().toLowerCase();
  return forwarders.some((f) => {
    const x = f.trim().toLowerCase().replace(/^@/, '');
    return !!x && (x.includes('@') ? a === x : a.endsWith(`@${x}`));
  });
}

/** El orden importa: "URGENTE GUIAS PARA RETORNO" pide regresar, no entregar. */
export const DEFAULT_RULES: RequestRule[] = [
  { type: 'regresar', phrases: ['REGRESO A BODEGA', 'RETORNO'] },
  { type: 'aclarar', phrases: ['POD NO RECONOCIDO'] },
  { type: 'localizar', phrases: ['ACTUALIZACION GUIA', 'ACTUALIZACION DE GUIA', 'ACTUALIZACION ESCANEO', 'ACTUALIZACION DE ESCANEO'] },
  { type: 'referencias', phrases: ['REFERENCIAS'] },
  { type: 'entregar', phrases: ['ALTA PRIORIDAD', 'PRIORIDAD ALTA', 'APOYO ENTREGA', 'AGILIZAR'] },
];

const PREFIX = /^\s*((re|rv|fw|fwd|enc)\s*:\s*)+/i;

export const isReply = (subject: string): boolean => /^\s*re\s*:/i.test(subject ?? '');
export const isForward = (subject: string): boolean => /^\s*(rv|fw|fwd|enc)\s*:/i.test(subject ?? '');
/** Asunto sin "RE:/RV:" y normalizado: identifica el hilo. */
export const baseSubject = (subject: string): string => normalize((subject ?? '').replace(PREFIX, ''));

/** Avisos que manda NUESTRO sistema ("Envíos con Prioridad Alta en Descarga"): si contaran, se haría un ciclo. */
export const isSystemMail = (subject: string): boolean => /^ENVIOS CON PRIORIDAD ALTA EN\b/.test(baseSubject(subject));

/** Correos del flujo de consolidados: nunca son solicitud por mencionar un número. */
const NOT_REQUEST = /^(PREALERTA|CARGA|SALIDA)\b/;

export function classifyRequest(subject: string, rules: RequestRule[]): RequestType | null {
  if (isSystemMail(subject)) return null;
  const s = ` ${baseSubject(subject)} `;
  if (NOT_REQUEST.test(s.trim())) return null;
  for (const r of rules) if (r.phrases.some((p) => normalize(p) && s.includes(` ${normalize(p)} `))) return r.type;
  return guidesInText(subject).length ? 'otro' : null;
}

/** Guías mencionadas en un texto, sin repetir. FedEx: 12 dígitos (también 4-4-4). DHL: solo con etiqueta AWB. */
export function guidesInText(text: string | null | undefined, carrier: 'fedex' | 'dhl' = 'fedex'): string[] {
  const out = new Set<string>();
  const re = carrier === 'dhl' ? /AWB\s*:?\s*(\d{10})(?!\d)/gi : /(?<![\d+])(\d{4}[ -]?\d{4}[ -]?\d{4})(?!\d)/g;
  for (const m of String(text ?? '').matchAll(re)) out.add(m[1].replace(/\D/g, ''));
  return [...out];
}

const HOUR = '(\\d{1,2})(?::(\\d{2}))?\\s*(?:hrs?|horas)';
const DAY = '(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?';

/** Límite escrito en el correo ("antes del día 12/21, 19:00 hrs" · "antes de las 16 hrs del 12/15/26"). FedEx usa mes/día. */
export function parseDeadline(text: string | null | undefined, receivedAt: Date): Date | null {
  const t = String(text ?? '').replace(/\s+/g, ' ');
  let day: string[] | null = null;
  let hour: string[] | null = null;
  const a = t.match(new RegExp(`antes del?(?: d[ií]a)? ${DAY},? ?(?:a las )?${HOUR}`, 'i'));
  if (a) [day, hour] = [a.slice(1, 4), a.slice(4, 6)];
  else {
    const b = t.match(new RegExp(`antes de las ${HOUR} del?(?: d[ií]a)? ${DAY}`, 'i'));
    if (b) [hour, day] = [b.slice(1, 3), b.slice(3, 6)];
  }
  if (!day || !hour) return null;
  let [mo, d] = [Number(day[0]), Number(day[1])];
  if (mo > 12) [mo, d] = [d, mo];
  const [h, mi] = [Number(hour[0]), Number(hour[1] ?? 0)];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 24 || mi > 59) return null;
  const build = (y: number) => new Date(Date.UTC(y, mo - 1, d, h + 7, mi)); // Hermosillo = UTC−7 fijo
  if (day[2]) return build(Number(day[2].length === 2 ? `20${day[2]}` : day[2]));
  const y = receivedAt.getUTCFullYear();
  // Sin año: el que quede más cerca de cuando llegó (cruce de diciembre a enero).
  return [build(y - 1), build(y), build(y + 1)].sort((p, q) => Math.abs(+p - +receivedAt) - Math.abs(+q - +receivedAt))[0];
}
