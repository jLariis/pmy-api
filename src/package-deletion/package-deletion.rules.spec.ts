import {
  blockReason,
  DEPENDENCIES,
  dependenciesFor,
  depKey,
  describeDependencies,
  parseTrackingNumbers,
} from './package-deletion.rules';

describe('package-deletion.rules', () => {
  it('borra primero las tablas con FK sin cascada', () => {
    const order = dependenciesFor('shipment').filter((d) => d.action === 'delete').map((d) => d.table);
    expect(order.indexOf('package_dispatch_history')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('package_dispatch_history')).toBeLessThan(order.indexOf('shipment_status'));
    expect(order).toContain('shipment_remittance');
  });

  it('guía de carga: no toca tablas que solo son de paquete, ni anula ingresos', () => {
    const tables = dependenciesFor('charge_shipment').map((d) => d.table);
    expect(tables).not.toContain('shipment_remittance');
    expect(tables).not.toContain('route_closure_pod_packages');
    expect(tables).not.toContain('income');
    expect(tables).toContain('inventory_charge_shipments');
    expect(dependenciesFor('charge_shipment').find((d) => d.table === 'package_dispatch_history')?.col).toBe('chargeShipmentId');
  });

  it('el ingreso del paquete se anula, no se borra', () => {
    expect(DEPENDENCIES.find((d) => d.table === 'income')?.action).toBe('annul');
  });

  it('una devolución activa bloquea; una deshecha no', () => {
    expect(blockReason({ [depKey({ table: 'devolution', action: 'block' })]: 1 })).toContain('Deshazla');
    expect(blockReason({ [depKey({ table: 'devolution', action: 'delete' })]: 2 })).toBeNull();
  });

  it('describe lo que depende en llano', () => {
    const c = {
      'package_dispatch_history:delete': 1,
      'shipment_status:delete': 4,
      'income:annul': 1,
      'daily_ld:delete': 2,
    };
    expect(describeDependencies('shipment', c)).toBe('1 salida · 4 eventos · 1 ingreso · 2 más');
    expect(describeDependencies('shipment', {})).toBe('Nada más');
  });

  it('separa guías pegadas desde Excel sin repetir', () => {
    expect(parseTrackingNumbers('385578335630\n399812047766, 385578335630\t 794617730021 ')).toEqual([
      '385578335630',
      '399812047766',
      '794617730021',
    ]);
  });
});
