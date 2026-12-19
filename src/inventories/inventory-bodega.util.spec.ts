import { inventoryStatusAction, mergeStatusSummary, planInventoryStatus } from './inventory-bodega.util';

describe('inventario → En bodega', () => {
  it('lo contado pasa a En bodega; lo terminado es conflicto y no se toca', () => {
    expect(inventoryStatusAction('en_ruta')).toBe('toBodega');
    expect(inventoryStatusAction('cliente_no_disponible')).toBe('toBodega');
    expect(inventoryStatusAction('pendiente')).toBe('toBodega');
    expect(inventoryStatusAction('recibido_en_bodega')).toBe('toBodega');
    expect(inventoryStatusAction('en_bodega')).toBe('keep');
    expect(inventoryStatusAction('es_ocurre')).toBe('keep');
    for (const st of ['entregado', 'entregado_en_bodega', 'entregado_por_fedex', 'devuelto_a_fedex', 'retorno_abandono_fedex', 'acargo_de_fedex']) {
      expect(inventoryStatusAction(st)).toBe('conflict');
    }
  });

  it('arma el plan y el resumen; respeta lo que se movió después del conteo', () => {
    const pkgs = [
      { id: '1', status: 'en_bodega' },
      { id: '2', status: 'en_ruta' },
      { id: '3', status: 'cliente_no_disponible' },
      { id: '4', status: 'pendiente' },
      { id: '5', status: 'entregado' },
      { id: '6', status: 'en_ruta' }, // salió a ruta después del conteo
    ];
    const { toBodega, conflicts, summary } = planInventoryStatus(pkgs, new Set(['6']));
    expect(toBodega.map((p) => p.id)).toEqual(['2', '3', '4']);
    expect(conflicts.map((p) => p.id)).toEqual(['5']);
    expect(summary).toEqual({
      inBodega: 4,
      corrected: 3,
      correctedFrom: { ruta: 1, dex: 1, pendiente: 1, otro: 0 },
      conflicts: 1,
      skippedLater: 1,
    });
  });

  it('suma los resúmenes de guías normales y F2', () => {
    const a = planInventoryStatus([{ id: 'a', status: 'en_ruta' }]).summary;
    const b = planInventoryStatus([{ id: 'b', status: 'entregado' }, { id: 'c', status: 'en_bodega' }]).summary;
    expect(mergeStatusSummary(a, b)).toMatchObject({ inBodega: 2, corrected: 1, conflicts: 1, correctedFrom: { ruta: 1 } });
  });
});
