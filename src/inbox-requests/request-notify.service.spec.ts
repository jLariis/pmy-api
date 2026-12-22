import { RequestNotifyService, retryDelayMs } from './request-notify.service';

const HOUR = 3_600_000;
const value = (w: any) => (w && typeof w === 'object' && '_value' in w ? w._value : w);

/** Repositorio en memoria: update por id o In(ids), y el "apartado" con su condición real. */
function repo(rows: any[]) {
  return {
    rows,
    find: async () => rows.map((r) => ({ ...r })),
    findOne: async () => rows[0] ?? null,
    findOneByOrFail: async () => ({ ...rows[0] }),
    query: async () => [{ name: 'Loreto' }],
    update: async (where: any, patch: any) => {
      const ids = [value(typeof where === 'string' ? where : where.id)].flat();
      rows.filter((r) => ids.includes(r.id)).forEach((r) => Object.assign(r, patch));
    },
    createQueryBuilder: () => {
      let set: any, p: any;
      const qb: any = {
        update: () => qb, set: (x: any) => ((set = x), qb), where: (_: string, x: any) => ((p = x), qb),
        execute: async () => {
          const r = rows.find((x) => x.id === p.id);
          const col = 'driverAttempts' in set ? 'driver' : 'manager';
          if (r[`${col}Attempts`] !== p.n) return { affected: 0 };
          r[`${col}Attempts`]++;
          r[`${col}ClaimAt`] = set[`${col}ClaimAt`];
          return { affected: 1 };
        },
      };
      return qb;
    },
  };
}

function setup(o: { settings?: any; request?: any; guides?: any[]; dispatch?: any; sub?: any; refresh?: (g: any[]) => void } = {}) {
  const now = Date.now();
  const req = repo([{ id: 'r', inboxMessageId: 'm', carrier: 'fedex', subject: 'ALTA PRIORIDAD', type: 'entregar', status: 'abierta', subsidiaryId: 's', receivedAt: new Date(now - 60_000),
    lastMessageAt: new Date(now - 60_000), validatedAt: new Date(), deadlineAt: null, managerNotifiedAt: null, managerClaimAt: null, managerAttempts: 0, managerDelivered: null, limitNotifiedAt: null, ...o.request }]);
  const guides = repo((o.guides ?? [{}]).map((g, i) => ({ id: `g${i}`, trackingNumber: `38500000010${i}`, recordId: `x${i}`, situation: 'atender', maxPriority: true, dispatchId: 'd', fedexCheckedAt: new Date(),
    fedexFailingSince: null, driverAttempts: 0, driverClaimAt: null, driverNotifiedDispatchId: null, managerNotifiedAt: null, dexAt: null, dexNotifiedAt: null, ...g })));
  const sent: { to: string; text: string; file: boolean }[] = [];
  let fail: string[] = [];
  const send = (file: boolean) => async (to: any, a: any, b: any) => {
    if (fail.includes(to.id)) return { status: 'fallido', error: 'WhatsApp no está conectado' };
    sent.push({ to: to.id, text: file ? b : a, file });
    return { status: 'enviado' };
  };
  const on = { driversEnabled: true, managersEnabled: true, driversEnabledAt: new Date(now - HOUR), managersEnabledAt: new Date(now - HOUR) };
  const requests = {
    getSettings: async () => ({ ...on, ...o.settings }),
    refresh: jest.fn(async () => { o.refresh?.(guides.rows); return { ...req.rows[0] }; }),
    excel: async () => ({ filename: 'a.xlsx', buffer: Buffer.from('x') }),
  };
  const dispatch = { id: 'd', stale: false, routeName: 'Centro', vehicle: 'V1', drivers: [{ name: 'Beto', phone: '6441234567' }], ...o.dispatch };
  const bell = jest.fn(async () => []);
  const svc = new RequestNotifyService(
    req as any, guides as any,
    { findOne: async () => o.sub ?? { managerUserIds: ['u'], whatsappNumbers: ['526440000001', '526440000002'], whatsappGroups: [] } } as any,
    { findOne: async () => null } as any, requests as any,
    { dispatches: async () => new Map([['d', dispatch], ['d2', { ...dispatch, id: 'd2' }]]), records: async () => new Map() } as any,
    { generalGroups: async () => [{ id: 'gen@g.us', name: 'General' }], subsidiaryUsers: async () => ['z'] } as any,
    { whatsappTo: send(false), whatsappDocumentTo: send(true), notifyUsers: bell } as any,
  );
  return { svc, sent, req: req.rows[0], guides: guides.rows, bell, requests, setFail: (x: string[]) => (fail = x) };
}
const DRIVER = '526441234567';

describe('RequestNotifyService', () => {
  it('avisa una vez al chofer (todas sus guías juntas) y a cada encargado con Excel; repetir no duplica', async () => {
    const t = setup({ guides: [{}, {}] });
    await t.svc.run('r');
    await t.svc.run('r');
    expect(t.sent.map((x) => [x.to, x.file])).toEqual([[DRIVER, false], ['526440000001', true], ['526440000002', true]]);
    expect(t.sent[0].text).toContain('385000000100');
    expect(t.sent[0].text).toContain('385000000101');
    expect(t.sent[1].text).toContain('chofer ya avisado (Beto)');
    expect(t.bell).toHaveBeenCalledTimes(1);
  });
  it('apagado o correo anterior al encendido: no avisa; el botón sí', async () => {
    for (const settings of [{ driversEnabled: false, managersEnabled: false }, { driversEnabledAt: new Date(), managersEnabledAt: new Date() }]) {
      const t = setup({ settings });
      await t.svc.run('r');
      expect(t.sent).toEqual([]);
      await t.svc.run('r', { manual: { userId: 'u', name: 'Ana' } });
      expect(t.sent).toHaveLength(3);
    }
  });
  it('sin sucursal no avisa a nadie', async () => {
    const t = setup({ request: { subsidiaryId: null } });
    await t.svc.run('r', { manual: { userId: 'u', name: 'Ana' } });
    expect(t.sent).toEqual([]);
  });
  it('si al validar resultó entregada, el chofer ya no recibe aviso', async () => {
    const t = setup({ refresh: (g) => Object.assign(g[0], { situation: 'no_se_hace', maxPriority: false }) });
    await t.svc.run('r');
    expect(t.sent.some((x) => x.to === DRIVER)).toBe(false);
    expect(t.sent[0].text).toContain('ya no se hacen');
  });
  it('si vuelve a salir en otra ruta, se avisa de nuevo solo al chofer', async () => {
    const t = setup();
    await t.svc.run('r');
    t.sent.length = 0;
    t.guides[0].dispatchId = 'd2';
    await t.svc.run('r');
    expect(t.sent.map((x) => x.to)).toEqual([DRIVER]);
  });
  it('chofer sin teléfono o salida vieja: lo dice al encargado y no consulta FedEx en cada vuelta', async () => {
    for (const [dispatch, txt] of [[{ drivers: [{ name: 'Beto', phone: '123' }] }, 'SIN teléfono'], [{ stale: true }, 'salida vieja']] as const) {
      const t = setup({ dispatch });
      await t.svc.run('r');
      expect(t.sent.some((x) => x.to === DRIVER)).toBe(false);
      expect(t.sent[0].text).toContain(txt);
      t.requests.refresh.mockClear();
      await t.svc.run('r');
      expect(t.requests.refresh).not.toHaveBeenCalled();
    }
  });
  it('WhatsApp caído: queda como no enviado y al reintentar no repite a quien ya le llegó', async () => {
    const t = setup();
    t.setFail(['526440000002']);
    await t.svc.run('r');
    expect(t.req.managerNotifiedAt).toBeNull();
    expect(t.req.managerError).toContain('no está conectado');
    t.sent.length = 0;
    t.setFail([]);
    await t.svc.run('r');
    expect(t.sent).toEqual([]); // aún no toca
    t.req.managerClaimAt = new Date(Date.now() - HOUR);
    await t.svc.run('r');
    expect(t.sent.map((x) => x.to)).toEqual(['526440000002']);
    expect(t.req.managerNotifiedAt).toBeTruthy();
  });
  it('FedEx sin responder: espera 10 minutos y después avisa con lo del sistema', async () => {
    const t = setup({ guides: [{ fedexCheckedAt: null, fedexFailingSince: new Date(Date.now() - 60_000) }] });
    await t.svc.run('r');
    expect(t.sent).toEqual([]);
    t.guides[0].fedexFailingSince = new Date(Date.now() - 11 * 60_000);
    await t.svc.run('r');
    expect(t.sent.length).toBe(3);
  });
  it('aclarar entrega: solo encargados; guía por revisar: el chofer no recibe nada', async () => {
    const a = setup({ request: { type: 'aclarar' }, guides: [{ maxPriority: false }] });
    await a.svc.run('r');
    expect(a.sent.map((x) => x.to)).toEqual(['526440000001', '526440000002']);
    const b = setup({ guides: [{ situation: 'revisar', maxPriority: false, dispatchId: null }] });
    await b.svc.run('r');
    expect(b.sent[0].text).toContain('Por revisar');
    expect(b.sent.some((x) => x.to === DRIVER)).toBe(false);
  });
  it('DEX y límite cercano se avisan una vez cada uno', async () => {
    const t = setup();
    await t.svc.run('r');
    t.sent.length = 0;
    t.guides[0].dexAt = new Date();
    t.req.deadlineAt = new Date(Date.now() + 30 * 60_000);
    await t.svc.run('r');
    await t.svc.run('r');
    expect(t.sent).toHaveLength(4); // 2 motivos × 2 encargados
  });
  it('sin encargados configurados usa los grupos generales', async () => {
    const t = setup({ sub: {} });
    await t.svc.run('r');
    expect(t.sent.map((x) => x.to)).toEqual([DRIVER, 'gen@g.us']);
  });
  it('los reintentos se espacian hasta una hora', () => expect([1, 2, 3, 9].map((n) => retryDelayMs(n) / 60_000)).toEqual([5, 10, 20, 60]));
});
