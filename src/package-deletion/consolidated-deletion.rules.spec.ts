import {
  chunk,
  consolidatedBlockReason,
  consolidatedWarnings,
  ConsolidatedDeletionCounts,
  deletedLines,
  describeConsolidatedDeletion,
  keptLines,
} from './consolidated-deletion.rules';

const counts = (over: Partial<ConsolidatedDeletionCounts> = {}): ConsolidatedDeletionCounts => ({
  shipments: 351, chargeShipments: 0, charges: 0, events: 1204, inventories: 2, dispatched: 0,
  incomes: 63, annulledAmount: 7686, activeDevolutions: 0, others: 0, ...over,
});

describe('consolidated deletion rules', () => {
  it('bloquea solo con devoluciones activas', () => {
    expect(consolidatedBlockReason(counts())).toBeNull();
    expect(consolidatedBlockReason(counts({ activeDevolutions: 1 }))).toBe('Una guía tiene una devolución activa. Deshazla primero desde Devoluciones.');
    expect(consolidatedBlockReason(counts({ activeDevolutions: 39 }))).toBe('39 guías tienen una devolución activa. Deshazlas primero desde Devoluciones.');
  });

  it('avisa de las guías que salieron a ruta', () => {
    expect(consolidatedWarnings(counts())).toEqual([]);
    expect(consolidatedWarnings(counts({ dispatched: 29 }))).toEqual(['29 guías salieron a ruta: se quitan de esa salida.']);
  });

  it('arma "Se borra" y "Se conserva" en llano', () => {
    expect(deletedLines(counts())).toEqual(['El consolidado', '351 guías y sus 1,204 eventos', '2 renglones de inventario']);
    expect(keptLines(counts())).toEqual(['63 ingresos (anulados)', 'Copia completa en el Historial', 'Registro en Auditoría']);
    expect(keptLines(counts({ incomes: 0 }))).toEqual(['Copia completa en el Historial', 'Registro en Auditoría']);
  });

  it('resume para Historial y campana', () => {
    expect(describeConsolidatedDeletion(counts())).toBe('351 guías · 63 ingresos anulados ($7,686.00)');
    expect(describeConsolidatedDeletion(counts({ shipments: 0, chargeShipments: 62, incomes: 0 }))).toBe('62 guías de carga');
    expect(describeConsolidatedDeletion(counts({ shipments: 0, incomes: 0 }))).toBe('Sin guías');
  });

  it('parte listas largas para IN (?)', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([])).toEqual([]);
  });
});

import { resolutionError, suggestDestination, suggestedResolutions, type ActiveDevolution, type DevolutionDestination } from './consolidated-deletion.rules';

const dest = (id: string, consNumber: string, date: string): DevolutionDestination => ({ consolidatedId: id, consNumber, date, subsidiaryId: 's', kind: 'charge_shipment', packageId: `p-${id}` });
const dev = (id: string, options: DevolutionDestination[], suggested: string | null): ActiveDevolution => ({ id, trackingNumber: `g-${id}`, date: null, reason: '12', options, suggested });

describe('devoluciones activas', () => {
  it('sugiere el activo con el mismo número; si no, el más reciente', () => {
    expect(suggestDestination('305821198046', [dest('b', '305822058642', '2026-10-06'), dest('a', '305821198046', '2026-09-30')])).toBe('a');
    expect(suggestDestination('X', [dest('a', '1', '2026-09-30'), dest('b', '2', '2026-10-06')])).toBe('b');
    expect(suggestDestination('X', [])).toBeNull();
  });

  it('sin opciones solo se puede borrar', () => {
    const devs = [dev('1', [dest('a', 'A', '2026-09-30')], 'a'), dev('2', [], null)];
    expect(suggestedResolutions(devs)).toEqual({ '1': { action: 'move', consolidatedId: 'a' }, '2': { action: 'delete' } });
  });

  it('exige decidir todas y mover solo a donde vive la guía', () => {
    const devs = [dev('1', [dest('a', 'A', '2026-09-30')], 'a'), dev('2', [], null)];
    expect(resolutionError(devs, {})).toBe('Falta decidir qué pasa con 2 devoluciones activas (moverlas o borrarlas).');
    expect(resolutionError(devs, { '1': { action: 'move', consolidatedId: 'a' } })).toBe('Falta decidir qué pasa con 1 devolución activa (moverla o borrarla).');
    expect(resolutionError(devs, { '1': { action: 'move', consolidatedId: 'zz' }, '2': { action: 'delete' } })).toBe('La guía g-1 no está en el consolidado elegido; elige otro o bórrala.');
    expect(resolutionError(devs, suggestedResolutions(devs))).toBeNull();
  });
});
