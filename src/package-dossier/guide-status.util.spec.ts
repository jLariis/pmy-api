import {
  cleanNote,
  GuideEvent,
  GuideRecord,
  guessCarrier,
  latestEvent,
  normalizeGuideList,
  recordsForQuery,
  resolveGuide,
} from './guide-status.util';

const NOW = new Date('2026-12-23T20:00:00Z');
const rec = (over: Partial<GuideRecord>): GuideRecord => ({
  id: 'a',
  kind: 'shipment',
  trackingNumber: '5859662900',
  dhlUniqueId: null,
  shipmentType: 'dhl',
  status: 'en_ruta',
  active: true,
  consolidatedId: 'c1',
  chargeId: null,
  createdAt: new Date('2026-12-20T15:00:00Z'),
  ...over,
});
const ev = (iso: string): GuideEvent => ({ date: new Date(iso), code: null, notes: null });

describe('guide-status.util', () => {
  it('limpia la lista: espacios, repetidas y orden', () => {
    expect(normalizeGuideList([' 3860 7098 7588', '5859662900', 5859662900, '', null, 'jd01'])).toEqual(['386070987588', '5859662900', 'JD01']);
    expect(normalizeGuideList('x')).toEqual([]);
  });

  it('deduce la paquetería por el número', () => {
    expect(guessCarrier('2894823842')).toBe('dhl');
    expect(guessCarrier('JD014600')).toBe('dhl');
    expect(guessCarrier('386070987588')).toBe('fedex');
  });

  it('quita los folios internos de la nota', () => {
    expect(cleanNote('Salida a ruta (Folio Despacho: abc)')).toBe('Salida a ruta');
    expect(cleanNote('Devolución registrada en sucursal: b45cbb94-84e0-481f-bbf8-75642b601230. Motivo: 08')).toBe('Devolución registrada. Motivo: 08');
    expect(cleanNote('Paquete confirmado en inventario físico en Navojoa · pasa a En bodega (estaba: en_ruta)')).toBe(
      'Paquete confirmado en inventario físico en Navojoa · pasa a En bodega (estaba: En ruta)',
    );
    expect(cleanNote('')).toBeNull();
  });

  it('a la misma hora gana el evento registrado después', () => {
    const date = new Date('2026-12-22T10:00:00Z');
    const a = { date, createdAt: new Date('2026-12-22T10:00:05Z'), n: 'a' };
    const b = { date, createdAt: new Date('2026-12-22T10:00:01Z'), n: 'b' };
    expect(latestEvent([a, b])?.n).toBe('a');
    expect(latestEvent([b, a])?.n).toBe('a');
    expect(latestEvent([])).toBeNull();
  });

  it('manda el viaje más reciente y avisa si uno anterior ya se entregó', () => {
    const r = resolveGuide(
      [
        rec({ id: 'viejo', status: 'entregado', consolidatedId: 'c0', createdAt: new Date('2026-11-01T00:00:00Z') }),
        rec({ id: 'nuevo', status: 'en_bodega' }),
      ],
      new Map([['viejo', ev('2026-11-02T00:00:00Z')], ['nuevo', ev('2026-12-22T00:00:00Z')]]),
      NOW,
    );
    expect(r?.record.id).toBe('nuevo');
    expect(r?.siblings).toHaveLength(1);
    expect(r?.alerts).toEqual(['reentregada']);
  });

  it('entre piezas del mismo consolidado manda la del movimiento más nuevo y avisa si difieren', () => {
    const r = resolveGuide(
      [rec({ id: 'p1', status: 'en_bodega' }), rec({ id: 'p2', status: 'entregado' })],
      new Map([['p1', ev('2026-12-21T10:00:00Z')], ['p2', ev('2026-12-22T10:00:00Z')]]),
      NOW,
    );
    expect(r?.record.id).toBe('p2');
    expect(r?.alerts).toEqual(['piezas']);
  });

  it('en ruta de otro día se mide con el día de Hermosillo, no el de UTC', () => {
    const one = [rec({})];
    // 23-dic 02:00Z = 22-dic 19:00 en Hermosillo → ayer.
    expect(resolveGuide(one, new Map([['a', ev('2026-12-23T02:00:00Z')]]), NOW)?.alerts).toEqual(['ruta_otro_dia']);
    expect(resolveGuide(one, new Map([['a', ev('2026-12-23T08:00:00Z')]]), NOW)?.alerts).toEqual([]);
  });

  it('pendiente sin eventos y registros dados de baja', () => {
    expect(resolveGuide([rec({ status: 'pendiente' })], new Map(), NOW)?.alerts).toEqual(['sin_movimientos']);
    const mixed = resolveGuide([rec({ id: 'baja', active: false, createdAt: NOW }), rec({ id: 'viva', status: 'en_bodega' })], new Map(), NOW);
    expect(mixed?.record.id).toBe('viva');
    expect(mixed?.alerts).toEqual([]);
    expect(resolveGuide([rec({ active: false, status: 'en_bodega' })], new Map(), NOW)?.alerts).toEqual(['baja']);
    expect(resolveGuide([], new Map(), NOW)).toBeNull();
  });

  it('un JD trae solo su pieza; la guía trae todas', () => {
    const all = [rec({ id: '1', dhlUniqueId: 'JD01' }), rec({ id: '2', dhlUniqueId: 'JD02' })];
    expect(recordsForQuery('JJD02', ['JJD02', 'JD02'], all).map((r) => r.id)).toEqual(['2']);
    expect(recordsForQuery('5859662900', ['5859662900'], all)).toHaveLength(2);
  });
});
