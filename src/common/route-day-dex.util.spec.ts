import { isRouteDayDex } from './route-day-dex.util';

// Caso real (ruta 954482998690, Hermosillo): routeDate 2026-12-15, DEX 17 a las 17:42 Hmo
// (2026-12-16T00:42Z), salida capturada a las 21:30 Hmo → el Time Shield lo descartaba.
const DEX_TIME = new Date('2026-12-16T00:42:00Z');

describe('isRouteDayDex', () => {
  it('deja pasar un DEX del mismo día operativo de la salida que tiene la guía en ruta', () => {
    expect(isRouteDayDex({ lateCaptureBranch: true,
      currentStatus: 'en_ruta', proposedStatus: 'cambio_fecha_solicitado',
      eventTime: DEX_TIME, routeDays: ['2026-12-15'],
    })).toBe(true);
  });

  it('acepta los DEX 93, 05 y 84', () => {
    for (const s of ['no_se_pudo_recolectar_el_cobro', 'restriccion_seguridad_ubicacion', 'demora_en_entrega']) {
      expect(isRouteDayDex({ lateCaptureBranch: true, currentStatus: 'en_ruta', proposedStatus: s, eventTime: DEX_TIME, routeDays: ['2026-12-15'] })).toBe(true);
    }
  });

  it('no deja pasar un DEX de un día anterior a la ruta', () => {
    expect(isRouteDayDex({ lateCaptureBranch: true,
      currentStatus: 'en_ruta', proposedStatus: 'cliente_no_disponible',
      eventTime: new Date('2026-12-15T01:00:00Z'), // 14 dic, 18:00 Hmo
      routeDays: ['2026-12-15'],
    })).toBe(false);
  });

  it('no deja pasar estatus que no son DEX (escaneos de bodega de la mañana)', () => {
    for (const s of ['pendiente', 'en_bodega', 'llegado_despues', 'recoleccion']) {
      expect(isRouteDayDex({ lateCaptureBranch: true, currentStatus: 'en_ruta', proposedStatus: s, eventTime: DEX_TIME, routeDays: ['2026-12-15'] })).toBe(false);
    }
  });

  it('solo aplica a guías en ruta', () => {
    expect(isRouteDayDex({ lateCaptureBranch: true,
      currentStatus: 'en_bodega', proposedStatus: 'direccion_incorrecta',
      eventTime: DEX_TIME, routeDays: ['2026-12-15'],
    })).toBe(false);
  });

  it('sucursal sin captura tardía (Cabo, Loreto…) → no aplica', () => {
    expect(isRouteDayDex({ lateCaptureBranch: false, currentStatus: 'en_ruta', proposedStatus: 'rechazado', eventTime: DEX_TIME, routeDays: ['2026-12-15'] })).toBe(false);
  });

  it('sin salida o sin hora de evento no aplica', () => {
    expect(isRouteDayDex({ lateCaptureBranch: true, currentStatus: 'en_ruta', proposedStatus: 'rechazado', eventTime: DEX_TIME, routeDays: [] })).toBe(false);
    expect(isRouteDayDex({ lateCaptureBranch: true, currentStatus: 'en_ruta', proposedStatus: 'rechazado', eventTime: 0, routeDays: ['2026-12-15'] })).toBe(false);
  });
});
