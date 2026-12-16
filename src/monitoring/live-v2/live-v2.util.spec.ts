import {
  stopStateOf,
  arrivalByStop,
  filterOutlierCoords,
  routePhase,
  haversineKm,
  estimateReturnMinutes,
  paceStopsPerHour,
  resolvePackage,
  eventKey,
  dueBucket,
  routeAlerts,
  stopGaps,
} from './live-v2.util';

const T = (hhmm: string) => new Date(`2026-12-13T${hhmm}:00Z`).getTime();

describe('live-v2.util', () => {
  describe('stopStateOf', () => {
    it('todas entregadas → done', () => expect(stopStateOf(['entregado', 'entregado'])).toBe('done'));
    it('todas con motivo (entregadas o DEX) y al menos un DEX → dex', () => expect(stopStateOf(['entregado', 'direccion_incorrecta'])).toBe('dex'));
    it('algunas resueltas y otras no → partial', () => expect(stopStateOf(['entregado', 'en_ruta'])).toBe('partial'));
    it('ninguna resuelta → pending', () => expect(stopStateOf(['en_ruta', 'pendiente'])).toBe('pending'));
    it('lista vacía → pending', () => expect(stopStateOf([])).toBe('pending'));
  });

  describe('arrivalByStop', () => {
    it('toma el PRIMER evento final (entrega/DEX) desde la salida de la ruta, por parada', () => {
      const events = [
        { stopKey: 'A', status: 'en_ruta', at: T('15:30') },
        { stopKey: 'A', status: 'entregado', at: T('16:10') },
        { stopKey: 'A', status: 'entregado', at: T('16:05') },
        { stopKey: 'B', status: 'cliente_no_disponible', at: T('17:00') },
        { stopKey: 'C', status: 'entregado', at: T('14:00') }, // antes de la salida: no cuenta
      ];
      const m = arrivalByStop(events, T('15:00'));
      expect(m.get('A')).toBe(T('16:05'));
      expect(m.get('B')).toBe(T('17:00'));
      expect(m.has('C')).toBe(false);
    });
  });

  describe('filterOutlierCoords', () => {
    const town = { lat: 27.129, lng: -109.838 };
    const near = (i: number) => ({ key: 'k' + i, lat: town.lat + i * 0.002, lng: town.lng - i * 0.002 });

    it('descarta coordenadas a más de N km de la mediana de su ruta (p. ej. Villa Juárez → Cancún)', () => {
      const pts = [near(1), near(2), near(3), near(4), { key: 'cancun', lat: 21.118, lng: -86.845 }];
      const out = filterOutlierCoords(pts, 25);
      expect(out.find((p) => p.key === 'cancun')).toMatchObject({ lat: null, lng: null, outOfZone: true });
      expect(out.filter((p) => p.lat !== null)).toHaveLength(4);
    });

    it('con menos de 3 coordenadas no descarta nada (no hay referencia confiable)', () => {
      const out = filterOutlierCoords([near(1), { key: 'x', lat: 21, lng: -86 }], 25);
      expect(out.every((p) => !p.outOfZone)).toBe(true);
    });

    it('respeta las coordenadas nulas', () => {
      const out = filterOutlierCoords([near(1), near(2), near(3), { key: 'n', lat: null, lng: null }], 25);
      expect(out.find((p) => p.key === 'n')).toMatchObject({ lat: null, outOfZone: false });
    });
  });

  describe('haversineKm / estimateReturnMinutes', () => {
    it('Bodega Obregon → Villa Juárez ≈ 40 km', () => {
      const km = haversineKm({ lat: 27.4863, lng: -109.9408 }, { lat: 27.129, lng: -109.838 });
      expect(km).toBeGreaterThan(38);
      expect(km).toBeLessThan(43);
    });
    it('el regreso usa factor de calle 1.3 a 40 km/h', () => {
      expect(estimateReturnMinutes(40)).toBe(78);
    });
  });

  describe('routePhase (la ruta TERMINA con el cierre)', () => {
    const base = { startAt: T('15:00'), closeAt: null, pendingStops: 3, lastArrivalAt: T('18:00'), lastActivityAt: T('18:00'), pacePerHour: 6, returnMinutes: 60 };

    it('con RouteClosure → closed y closeEta = closeDate', () => {
      const r = routePhase({ ...base, now: T('23:00'), closeAt: T('22:40'), pendingStops: 0 });
      expect(r.phase).toBe('closed');
      expect(r.closeEta).toBe(T('22:40'));
    });
    it('antes de salir → notstarted', () => expect(routePhase({ ...base, now: T('14:00') }).phase).toBe('notstarted'));
    it('con paradas pendientes → route, cierre est. = ahora + restantes/ritmo + regreso + 15', () => {
      const r = routePhase({ ...base, now: T('19:00') });
      expect(r.phase).toBe('route');
      // 3 paradas / 6 por hora = 30 min; + 60 regreso + 15 margen = 105 min
      expect(r.closeEta).toBe(T('19:00') + 105 * 60_000);
    });
    it('sin ritmo conocido → route sin cierre estimado', () => {
      expect(routePhase({ ...base, now: T('19:00'), pacePerHour: null }).closeEta).toBeNull();
    });
    it('sin pendientes, aún en tiempo de regreso → returning', () => {
      const r = routePhase({ ...base, now: T('18:30'), pendingStops: 0 });
      expect(r.phase).toBe('returning');
      expect(r.closeEta).toBe(T('18:00') + (10 + 60 + 15) * 60_000);
    });
    it('sin pendientes y ya pasó el regreso, sin cierre → atbase (alerta)', () => {
      const r = routePhase({ ...base, now: T('20:00'), pendingStops: 0 });
      expect(r.phase).toBe('atbase');
      expect(r.closeEta).toBeNull();
      expect(r.minutesWithoutClosure).toBe(120);
    });
    it('idleMinutes = ahora − última actividad', () => {
      expect(routePhase({ ...base, now: T('18:45') }).idleMinutes).toBe(45);
    });
  });

  describe('paceStopsPerHour', () => {
    it('paradas/h entre la primera y la última llegada (no hasta ahora)', () => {
      // 7 llegadas en 3 h → 6 intervalos / 3 h = 2.0
      expect(paceStopsPerHour([0, 1, 2, 3, 4, 5, 6].map((i) => T('15:00') + i * 30 * 60_000))).toBe(2);
    });
    it('null con menos de 2 llegadas o menos de 15 min', () => {
      expect(paceStopsPerHour([T('15:00')])).toBeNull();
      expect(paceStopsPerHour([T('15:00'), T('15:10')])).toBeNull();
    });
  });
});

describe('resolvePackage', () => {
  const start = T('15:40'); // la salida de hoy
  it('un DEX de AYER (rezago que se volvió a mandar) no cuenta para la ruta de hoy', () => {
    const r = resolvePackage({ status: 'en_ruta', fedexStatus: 'cliente_no_disponible', fedexExceptionCode: '08', lastScanAt: '2026-12-13T03:14:00.000Z' }, start);
    expect(r.status).toBe('en_ruta');
    expect(r.statusAt).toBeNull();
    expect(r.previous).toEqual({ status: 'cliente_no_disponible', exceptionCode: '08', at: '2026-12-13T03:14:00.000Z' });
  });
  it('un DEX de hoy cuenta, con su código', () => {
    const r = resolvePackage({ status: 'en_ruta', fedexStatus: 'direccion_incorrecta', fedexExceptionCode: '03', lastScanAt: '2026-12-13T17:10:00.000Z' }, start);
    expect(r).toEqual({ status: 'direccion_incorrecta', statusAt: '2026-12-13T17:10:00.000Z', exceptionCode: '03', previous: null });
  });
  it('si la BD ya tiene ese mismo resultado, usa su hora y su código', () => {
    const r = resolvePackage(
      { status: 'cliente_no_disponible', fedexStatus: 'cliente_no_disponible', fedexExceptionCode: '', lastScanAt: '2026-12-13T18:00:00.000Z' },
      start,
      { status: 'cliente_no_disponible', at: '2026-12-13T17:55:00.000Z', exceptionCode: '08' },
    );
    expect(r.statusAt).toBe('2026-12-13T17:55:00.000Z');
    expect(r.exceptionCode).toBe('08');
  });
  it('una entrega no lleva código de DEX', () => {
    expect(resolvePackage({ status: 'entregado', fedexStatus: null, lastScanAt: '2026-12-13T18:00:00.000Z' }, start).exceptionCode).toBeNull();
  });
  it('el id del evento es el mismo venga de donde venga', () => {
    expect(eventKey('d1', '123', 'Entregado')).toBe(eventKey('d1', '123', 'entregado'));
  });
});

describe('dueBucket (riesgo de Local Delay)', () => {
  const dayStart = T('07:00'), dayEnd = dayStart + 86_400_000 - 1, now = T('20:00');
  it('separa el rezago de días anteriores de lo vencido hoy', () => {
    expect(dueBucket(dayStart - 1, now, dayStart, dayEnd)).toBe('backlog');
    expect(dueBucket(T('19:00'), now, dayStart, dayEnd)).toBe('overdue');
  });
  it('por vencer (≤45 min), hoy, otro día, sin compromiso', () => {
    expect(dueBucket(T('20:30'), now, dayStart, dayEnd)).toBe('soon');
    expect(dueBucket(T('23:00'), now, dayStart, dayEnd)).toBe('today');
    expect(dueBucket(dayEnd + 1, now, dayStart, dayEnd)).toBe('later');
    expect(dueBucket(null, now, dayStart, dayEnd)).toBeNull();
  });
});

describe('routeAlerts (semáforo)', () => {
  const base = { closed: false, phase: 'route' as const, overdue: 0, dueSoon: 0, backlog: 0, longestGap: null, visited: 3, idleMinutes: 5, dexStops: 0, noScan: 0 };
  it('el rezago se informa pero NO pone la ruta en rojo', () => {
    const r = routeAlerts({ ...base, backlog: 12 });
    expect(r.severity).toBe('normal');
    expect(r.alerts).toEqual([{ severity: 'info', code: 'backlog', value: 12 }]);
  });
  it('vencidas hoy → crítica; por vencer → atención', () => {
    expect(routeAlerts({ ...base, overdue: 1 }).severity).toBe('crit');
    expect(routeAlerts({ ...base, dueSoon: 2 }).severity).toBe('warn');
  });
  it('huecos y falta de actividad: 30/60 y 45/90 min', () => {
    expect(routeAlerts({ ...base, longestGap: { minutes: 35, from: 'A', to: 'B' } }).severity).toBe('warn');
    expect(routeAlerts({ ...base, longestGap: { minutes: 70, from: 'A', to: 'B' } }).severity).toBe('crit');
    expect(routeAlerts({ ...base, idleMinutes: 50 }).severity).toBe('warn');
    expect(routeAlerts({ ...base, idleMinutes: 95 }).severity).toBe('crit');
    expect(routeAlerts({ ...base, phase: 'returning', idleMinutes: 95 }).severity).toBe('normal');
  });
  it('cerrada: sin alertas', () => expect(routeAlerts({ ...base, closed: true, overdue: 5 })).toEqual({ alerts: [], severity: 'done' }));
  it('ordena crítico → atención → info', () => {
    const r = routeAlerts({ ...base, noScan: 2, dueSoon: 1, overdue: 1 });
    expect(r.alerts.map((a) => a.code)).toEqual(['overdue', 'due_soon', 'no_scan']);
  });
});

describe('stopGaps', () => {
  it('promedio y hueco más largo entre llegadas', () => {
    const g = stopGaps([{ at: T('10:00'), label: 'A' }, { at: T('10:20'), label: 'B' }, { at: T('11:30'), label: 'C' }]);
    expect(g).toEqual({ avgMinutes: 45, longest: { minutes: 70, from: 'B', to: 'C' } });
    expect(stopGaps([{ at: T('10:00'), label: 'A' }])).toEqual({ avgMinutes: null, longest: null });
  });
});
