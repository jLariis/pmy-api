import { countPriority, decideGuide, GuideRecord, isMaxPriority, pickCurrent, staleBefore } from './request-guide.util';

const rec = (o: Partial<GuideRecord>): GuideRecord => ({
  id: 'a', kind: 'shipment', status: 'en_ruta', createdAt: new Date('2026-12-11T18:00:00Z'), subsidiaryId: 'lor', dispatchId: null, dispatchOpen: false, ...o,
});

describe('pickCurrent (guías repetidas)', () => {
  it('sin registros', () => expect(pickCurrent([])).toEqual({ current: null, conflict: null, candidates: [] }));
  it('mismo día con y sin ruta: el que va en la salida abierta', () => {
    const r = pickCurrent([rec({ id: 'sin', createdAt: new Date('2026-12-11T19:00:00Z') }), rec({ id: 'con', dispatchId: 'd1', dispatchOpen: true })]);
    expect(r.current?.id).toBe('con');
    expect(r.conflict).toBeNull();
  });
  it('viaje anterior devuelto no cuenta', () => {
    const r = pickCurrent([rec({ id: 'viejo', status: 'devuelto_a_fedex', createdAt: new Date('2026-11-19T18:00:00Z') }), rec({ id: 'nuevo' })]);
    expect(r.current?.id).toBe('nuevo');
  });
  it('un duplicado pendiente no revive la entregada del mismo día', () => {
    const r = pickCurrent([rec({ id: 'p', status: 'pendiente', createdAt: new Date('2026-12-11T20:00:00Z') }), rec({ id: 'e', status: 'entregado' })]);
    expect(r.current?.id).toBe('e');
  });
  it('dos salidas abiertas o dos sucursales: por revisar', () => {
    expect(pickCurrent([rec({ id: '1', dispatchId: 'd1', dispatchOpen: true }), rec({ id: '2', dispatchId: 'd2', dispatchOpen: true })]).conflict).toBe('dos_rutas');
    expect(pickCurrent([rec({ id: '1' }), rec({ id: '2', subsidiaryId: 'cabo' })]).conflict).toBe('dos_sucursales');
  });
  it('la elección de una persona manda', () => {
    const l = [rec({ id: '1', dispatchId: 'd1', dispatchOpen: true }), rec({ id: '2', dispatchId: 'd2', dispatchOpen: true })];
    expect(pickCurrent(l, '2')).toMatchObject({ current: { id: '2' }, conflict: null });
    expect(pickCurrent(l, 'borrado').conflict).toBe('dos_rutas');
  });
});

describe('decideGuide', () => {
  const base = { type: 'entregar' as const, conflict: null, fedex: null };
  it('solo entregada o devuelta detienen, en sistema o en FedEx', () => {
    for (const s of ['entregado', 'entregado_por_fedex', 'entregado_en_bodega', 'devuelto_a_fedex', 'retorno_abandono_fedex']) {
      expect(decideGuide({ ...base, current: rec({ status: s }) }).situation).toBe('no_se_hace');
      expect(decideGuide({ ...base, current: rec({}), fedex: { status: s, eventAt: new Date('2026-12-12T18:00:00Z') } }).situation).toBe('no_se_hace');
    }
    for (const s of ['cliente_no_disponible', 'rechazado', 'direccion_incorrecta', 'en_bodega', 'desconocido', 'acargo_de_fedex'])
      expect(decideGuide({ ...base, current: rec({ status: s }), fedex: { status: s, eventAt: null } }).situation).toBe('atender');
  });
  it('un evento de FedEx de un viaje anterior no cuenta', () => {
    expect(decideGuide({ ...base, current: rec({}), fedex: { status: 'devuelto_a_fedex', eventAt: new Date('2026-11-20T18:00:00Z') } }).situation).toBe('atender');
  });
  it('entregada el mismo día aunque el alta se capturó más tarde sí cuenta', () => {
    expect(decideGuide({ ...base, current: rec({}), fedex: { status: 'entregado', eventAt: new Date('2026-12-11T16:00:00Z') } }).situation).toBe('no_se_hace');
  });
  it('no está en el sistema: decide FedEx', () => {
    expect(decideGuide({ ...base, current: null }).situation).toBe('atender');
    expect(decideGuide({ ...base, current: null, fedex: { status: 'entregado', eventAt: null } }).situation).toBe('no_se_hace');
  });
  it('conflicto y sin clasificar: por revisar; FedEx entregada gana al conflicto', () => {
    expect(decideGuide({ ...base, current: rec({}), conflict: 'dos_rutas' }).situation).toBe('revisar');
    expect(decideGuide({ ...base, type: 'otro', current: rec({}) }).situation).toBe('revisar');
    expect(decideGuide({ ...base, current: rec({}), conflict: 'dos_rutas', fedex: { status: 'entregado', eventAt: null } }).situation).toBe('no_se_hace');
  });
  it('POD y referencias se atienden aunque esté entregada, sin prioridad máxima', () => {
    for (const type of ['aclarar', 'referencias'] as const) {
      expect(decideGuide({ ...base, type, current: rec({ status: 'entregado' }) }).situation).toBe('atender');
      expect(isMaxPriority(type, 'atender')).toBe(false);
    }
    expect(isMaxPriority('entregar', 'atender')).toBe(true);
    expect(isMaxPriority('entregar', 'revisar')).toBe(false);
  });
});

describe('countPriority', () => {
  it('cada guía cuenta en un solo renglón', () => {
    const g = (situation: any, systemStatus: string | null, o: object = {}) => ({ situation, systemStatus, fedexStatus: null, dispatchId: null, ...o });
    expect(countPriority([
      g('no_se_hace', 'entregado'), g('no_se_hace', 'pendiente', { fedexStatus: 'retorno_abandono_fedex' }), g('no_se_hace', 'en_ruta', { fedexStatus: 'entregado' }),
      g('atender', 'en_ruta', { dispatchId: 'd' }), g('atender', 'en_bodega'), g('revisar', 'en_ruta', { dispatchId: 'd' }), g('atender', null),
    ])).toEqual({ total: 7, delivered: 2, returned: 1, onRoute: 1, inWarehouse: 1, review: 1, notLocated: 1 });
  });
});

it('staleBefore: ayer a las 00:00 de Hermosillo, también de noche', () => {
  expect(staleBefore(Date.parse('2026-12-22T01:30:00Z')).toISOString()).toBe('2026-12-20T07:00:00.000Z'); // 21 dic 18:30 local
  expect(staleBefore(Date.parse('2026-12-21T15:00:00Z')).toISOString()).toBe('2026-12-20T07:00:00.000Z');
});

describe('dos salidas abiertas', () => {
  const a = (o: Partial<GuideRecord>) => rec({ id: 'a', dispatchId: 'd1', dispatchOpen: true, driverKey: 'Beto', ...o });
  const b = (o: Partial<GuideRecord>) => rec({ id: 'b', dispatchId: 'd2', dispatchOpen: true, driverKey: 'Beto', createdAt: new Date('2026-12-11T19:00:00Z'), ...o });
  it('del mismo chofer: no hay nada que elegir, se usa la más reciente', () => {
    const r = pickCurrent([a({}), b({})]);
    expect([r.conflict, r.current?.id]).toEqual([null, 'b']);
  });
  it('de choferes distintos (o sin chofer): decide una persona', () => {
    expect(pickCurrent([a({}), b({ driverKey: 'Ana' })]).conflict).toBe('dos_rutas');
    expect(pickCurrent([a({ driverKey: null }), b({ driverKey: null })]).conflict).toBe('dos_rutas');
  });
  it('una vieja sin cerrar no compite con la actual', () => {
    const r = pickCurrent([a({}), b({ driverKey: 'Ana', dispatchStale: true })]);
    expect([r.conflict, r.current?.id]).toEqual([null, 'a']);
  });
});
