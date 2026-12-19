import { expiryOrigin, summarizeExpiry } from './expiry-origin.util';

// Hermosillo = UTC-7. 17/12 18:00 local = 18/12 01:00Z.
const DUE = '2026-12-18T01:00:00Z';

describe('expiryOrigin', () => {
  it('llegó después de su día de vencimiento → llego_vencido', () => {
    expect(expiryOrigin({ commitDateTime: DUE, receivedAt: '2026-12-18T16:00:00Z' }, '2026-12-18T20:00:00Z')).toBe('llego_vencido');
  });

  it('llegó el mismo día que vence → vence_hoy, no llego_vencido', () => {
    // 17/12 23:00 local = 18/12 06:00Z, mismo día de negocio que el vencimiento.
    expect(expiryOrigin({ commitDateTime: DUE, receivedAt: '2026-12-18T06:00:00Z' }, '2026-12-18T06:30:00Z')).toBe('vence_hoy');
  });

  it('llegó a tiempo y pasó su día con nosotros → se_nos_vencio', () => {
    expect(expiryOrigin({ commitDateTime: DUE, receivedAt: '2026-12-15T16:00:00Z' }, '2026-12-18T16:00:00Z')).toBe('se_nos_vencio');
  });

  it('entregado tarde → se_nos_vencio; entregado a tiempo → a_tiempo', () => {
    const base = { commitDateTime: DUE, receivedAt: '2026-12-15T16:00:00Z' };
    expect(expiryOrigin({ ...base, deliveredAt: '2026-12-18T19:00:00Z' }, '2026-12-20T00:00:00Z')).toBe('se_nos_vencio');
    expect(expiryOrigin({ ...base, deliveredAt: '2026-12-17T20:00:00Z' }, '2026-12-20T00:00:00Z')).toBe('a_tiempo');
  });

  it('sin fecha de vencimiento o de recepción → sin_dato', () => {
    expect(expiryOrigin({ commitDateTime: null, receivedAt: '2026-12-15T16:00:00Z' })).toBe('sin_dato');
    expect(expiryOrigin({ commitDateTime: DUE, receivedAt: null })).toBe('sin_dato');
  });

  it('a tiempo cuando vence después', () => {
    expect(expiryOrigin({ commitDateTime: DUE, receivedAt: '2026-12-15T16:00:00Z' }, '2026-12-16T16:00:00Z')).toBe('a_tiempo');
  });
});

describe('summarizeExpiry', () => {
  it('cuenta por responsable a la fecha dada', () => {
    const asOf = '2026-12-18T16:00:00Z'; // 18/12 09:00 local
    const s = summarizeExpiry(
      [
        { commitDateTime: '2026-12-17T01:00:00Z', receivedAt: '2026-12-18T15:00:00Z' }, // llegó vencida
        { commitDateTime: '2026-12-17T01:00:00Z', receivedAt: '2026-12-15T15:00:00Z' }, // se nos venció
        { commitDateTime: '2026-12-19T01:00:00Z', receivedAt: '2026-12-15T15:00:00Z' }, // vence hoy
        { commitDateTime: '2026-12-21T01:00:00Z', receivedAt: '2026-12-15T15:00:00Z' }, // a tiempo
      ],
      asOf,
    );
    expect(s).toEqual({ receivedLate: 1, expiredWithUs: 1, dueToday: 1 });
  });
});
