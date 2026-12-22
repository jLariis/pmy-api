import { answeredInTime, answeredRequests, answerState, autoCloseAt, isOwnReply, summarizeAnswers } from './request-answer.util';

const d = (s: string) => new Date(`2026-12-${s}:00Z`);
const own = ['paqueteriaymensajeriadelyaqui.com'];

describe('respuestas de nuestra gente', () => {
  it('solo "RE:" de un correo propio', () => {
    expect(isOwnReply({ fromAddress: 'pmylapaz@paqueteriaymensajeriadelyaqui.com', subject: 'Re: POD NO RECONOCIDO 385000000101' }, own)).toBe(true);
    expect(isOwnReply({ fromAddress: 'pmylapaz@paqueteriaymensajeriadelyaqui.com', subject: 'RV: ALTA PRIORIDAD' }, own)).toBe(false);
    expect(isOwnReply({ fromAddress: 'a@fedex.com', subject: 'Re: POD' }, own)).toBe(false);
    expect(isOwnReply({ fromAddress: 'a@hotmail.com', subject: 'Re: POD' }, own)).toBe(false);
  });

  it('une por asunto y guía; varias solicitudes cuentan; una posterior no', () => {
    const r = (id: string, threadKey: string, guides: string[], at = d('19T10:00')) => ({ id, threadKey, guides, receivedAt: at });
    const reqs = [r('a', 'ALTA PRIORIDAD', ['1', '2']), r('b', 'ALTA PRIORIDAD', ['3']), r('c', 'REFERENCIAS', ['1']), r('d', 'ALTA PRIORIDAD', ['1'], d('21T10:00'))];
    const ids = (g: string[], subject = 'RE: ALTA PRIORIDAD') => answeredRequests({ subject, receivedAt: d('20T10:00') }, g, reqs).map((x) => x.id);
    expect(ids(['2'])).toEqual(['a']);
    expect(ids(['1', '3'])).toEqual(['a', 'b']);
    expect(ids(['9'])).toEqual([]);
    expect(ids([])).toEqual([]); // dos posibles: no se adivina
    expect(ids([], 'RE: Referencias')).toEqual(['c']);
  });

  it('respondida, a tiempo o tarde, y FedEx vuelve a escribir', () => {
    const a = [{ answeredAt: d('19T12:00'), byName: 'Loreto' }, { answeredAt: d('19T18:00'), byName: 'La Paz' }];
    const s = summarizeAnswers(d('19T10:00'), a);
    expect(s).toEqual({ firstAnsweredAt: d('19T12:00'), answeredAt: d('19T18:00'), answeredByName: 'La Paz' });
    expect(answerState(s)).toBe('respondida');
    expect(answeredInTime({ ...s, deadlineAt: d('19T13:00') })).toBe(true);
    expect(answeredInTime({ ...s, deadlineAt: d('19T11:00') })).toBe(false);
    expect(answeredInTime({ ...s, deadlineAt: null })).toBeNull();
    const back = summarizeAnswers(d('20T09:00'), a);
    expect([answerState(back), back.firstAnsweredAt]).toEqual(['volvio_a_escribir', null]);
    expect(answerState(summarizeAnswers(d('19T10:00'), []))).toBe('sin_respuesta');
  });

  it('cierre automático: solo aclarar y referencias; reabrir reinicia los días', () => {
    const r = { type: 'aclarar' as const, status: 'abierta', firstAnsweredAt: d('10T12:00'), answeredAt: d('10T12:00'), reopenedAt: null };
    expect(autoCloseAt(r, 3)).toEqual(d('13T12:00'));
    expect(autoCloseAt({ ...r, reopenedAt: d('15T12:00') }, 3)).toEqual(d('18T12:00'));
    expect(autoCloseAt(r, 0)).toBeNull();
    expect(autoCloseAt({ ...r, type: 'entregar' }, 3)).toBeNull();
    expect(autoCloseAt({ ...r, firstAnsweredAt: null }, 3)).toBeNull();
  });
});
