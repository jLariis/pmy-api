import { baseSubject, isAuthorizedForwarder, isReply, RequestType } from './request-rules.util';

/** Reglas puras de "Respondida": qué correo es respuesta nuestra y qué dice de la solicitud. */
const DAY = 86_400_000;

/** "RE:" mandado desde un correo propio. */
export const isOwnReply = (m: { fromAddress: string; subject: string }, own: string[]): boolean => isReply(m.subject) && isAuthorizedForwarder(m.fromAddress, own);

/**
 * Solicitudes que contesta un correo: mismo asunto, llegaron antes y comparten alguna guía. Si el
 * correo no menciona ninguna guía, solo cuenta cuando hay una única solicitud posible.
 */
export function answeredRequests<T extends { threadKey: string; receivedAt: Date; guides: string[] }>(m: { subject: string; receivedAt: Date }, guides: string[], reqs: T[]): T[] {
  const key = baseSubject(m.subject).slice(0, 190);
  const cands = reqs.filter((r) => r.threadKey === key && r.receivedAt < m.receivedAt);
  const shared = cands.filter((r) => r.guides.some((g) => guides.includes(g)));
  if (shared.length) return shared;
  return !guides.length && cands.length === 1 ? cands : [];
}

export interface AnswerSummary { firstAnsweredAt: Date | null; answeredAt: Date | null; answeredByName: string | null }

/** Última respuesta y la primera después del último correo de FedEx (null = nos volvieron a escribir). */
export function summarizeAnswers(lastMessageAt: Date, answers: { answeredAt: Date; byName: string }[]): AnswerSummary {
  const list = [...answers].sort((a, b) => +a.answeredAt - +b.answeredAt);
  const last = list[list.length - 1];
  return { firstAnsweredAt: list.find((a) => a.answeredAt >= lastMessageAt)?.answeredAt ?? null, answeredAt: last?.answeredAt ?? null, answeredByName: last?.byName ?? null };
}

export type AnswerState = 'sin_respuesta' | 'respondida' | 'volvio_a_escribir';
export const answerState = (r: Pick<AnswerSummary, 'firstAnsweredAt' | 'answeredAt'>): AnswerState =>
  r.firstAnsweredAt ? 'respondida' : r.answeredAt ? 'volvio_a_escribir' : 'sin_respuesta';

/** null = sin límite o todavía sin responder. */
export const answeredInTime = (r: { firstAnsweredAt: Date | null; deadlineAt: Date | null }): boolean | null =>
  r.firstAnsweredAt && r.deadlineAt ? r.firstAnsweredAt <= r.deadlineAt : null;

/** Solo "Aclarar" y "Referencias": lo que piden es una respuesta. Las demás se cierran por su guía. */
export function autoCloseAt(r: { type: RequestType; status: string; firstAnsweredAt: Date | null; answeredAt: Date | null; reopenedAt: Date | null }, days: number): Date | null {
  if (!days || r.status !== 'abierta' || !r.firstAnsweredAt || !['aclarar', 'referencias'].includes(r.type)) return null;
  return new Date(Math.max(+r.answeredAt!, +(r.reopenedAt ?? 0)) + days * DAY);
}
