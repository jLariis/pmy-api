import { DeliveryHeaderRule } from './delivery-header.rule';
import { TimeShieldRule } from './time-shield.rule';
import { makeCtx } from './test-helpers';
import { ShipmentStatusType } from 'src/common/enums/shipment-status-type.enum';

describe('DeliveryHeaderRule', () => {
  const rule = new DeliveryHeaderRule();
  it('header DL → ENTREGADO aunque el propuesto sea otro', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.EN_BODEGA });
    ctx.normalized.header.isDeliveredHeader = true;
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.ENTREGADO);
  });
  it('sin header DL → no toca', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.EN_BODEGA });
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.EN_BODEGA);
  });
});

describe('TimeShieldRule', () => {
  const rule = new TimeShieldRule();
  const t = (iso: string) => new Date(iso);

  it('evento FedEx MÁS VIEJO que la op interna → conserva el actual', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.EN_BODEGA });
    ctx.existing.lastOpTime = t('2026-08-20T18:00:00Z').getTime();
    ctx.normalized.latest = { occurredAt: t('2026-08-20T10:00:00Z') } as any; // más viejo
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.EN_RUTA); // conservado
  });

  it('evento FedEx MÁS NUEVO → respeta a FedEx', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.EN_BODEGA });
    ctx.existing.lastOpTime = t('2026-08-20T10:00:00Z').getTime();
    ctx.normalized.latest = { occurredAt: t('2026-08-20T18:00:00Z') } as any; // más nuevo
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.EN_BODEGA);
  });

  it('ENTREGADO siempre gana (aunque sea más viejo)', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.ENTREGADO });
    ctx.existing.lastOpTime = t('2026-08-20T18:00:00Z').getTime();
    ctx.normalized.latest = { occurredAt: t('2026-08-20T10:00:00Z') } as any;
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.ENTREGADO);
  });

  it('bodega-FedEx: evento del MISMO DÍA gana sobre EN_RUTA de captura tardía (arista B)', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.RECHAZADO, subsidiary: { allowSameDayPreRegistrationFedexEvents: true } });
    // Reloj fijo a media tarde Hermosillo: "hace 3h" no debe cruzar la medianoche local
    // (antes fallaba si la suite corría entre 00:00 y 03:00 Hermosillo).
    jest.useFakeTimers().setSystemTime(t('2026-08-20T20:00:00Z')); // 13:00 Hermosillo
    try {
      const eventHoy = new Date(Date.now() - 3 * 3600_000); // hace 3h (mismo día)
      ctx.normalized.latest = { occurredAt: eventHoy } as any;
      ctx.existing.lastOpTime = Date.now(); // EN_RUTA "capturado" ahora (más nuevo que el evento)
      rule.apply(ctx);
      expect(ctx.proposedStatus).toBe(ShipmentStatusType.RECHAZADO); // FedEx gana, no se revierte
    } finally {
      jest.useRealTimers();
    }
  });

  it('sucursal normal: NO aplica la excepción de bodega-FedEx → conserva EN_RUTA', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.RECHAZADO, subsidiary: { allowSameDayPreRegistrationFedexEvents: false } });
    const eventHoy = new Date(Date.now() - 3 * 3600_000);
    ctx.normalized.latest = { occurredAt: eventHoy } as any;
    ctx.existing.lastOpTime = Date.now();
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.EN_RUTA); // Time Shield protege
  });

  it('DEX del día de la salida gana aunque la salida se capture después (Hermosillo, ruta 954482998690)', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.CAMBIO_FECHA_SOLICITADO, subsidiary: { allowSameDayPreRegistrationFedexEvents: true } });
    ctx.normalized.latest = { occurredAt: t('2026-12-16T00:42:00Z') } as any; // 15 dic 17:42 Hmo
    ctx.existing.lastOpTime = t('2026-12-16T04:30:51Z').getTime(); // salida capturada 21:30 Hmo
    ctx.existing.ourRouteDays = ['2026-12-15'];
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.CAMBIO_FECHA_SOLICITADO);
  });

  it('sucursal normal: un DEX del día de la salida capturado después NO pisa EN_RUTA', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.RECHAZADO, subsidiary: { allowSameDayPreRegistrationFedexEvents: false } });
    ctx.normalized.latest = { occurredAt: t('2026-12-16T00:42:00Z') } as any;
    ctx.existing.lastOpTime = t('2026-12-16T04:30:51Z').getTime();
    ctx.existing.ourRouteDays = ['2026-12-15'];
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.EN_RUTA);
  });

  it('un escaneo de bodega del día de la salida NO regresa a bodega una guía en ruta', () => {
    const ctx = makeCtx({ current: ShipmentStatusType.EN_RUTA, proposed: ShipmentStatusType.EN_BODEGA, subsidiary: { allowSameDayPreRegistrationFedexEvents: true } });
    ctx.normalized.latest = { occurredAt: t('2026-12-15T16:00:00Z') } as any;
    ctx.existing.lastOpTime = t('2026-12-16T04:30:51Z').getTime();
    ctx.existing.ourRouteDays = ['2026-12-15'];
    rule.apply(ctx);
    expect(ctx.proposedStatus).toBe(ShipmentStatusType.EN_RUTA);
  });
});
