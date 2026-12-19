import { loadLatestDexCodes } from './latest-dex-codes.util';

const row = (refId: string, ts: string, status: string, code: string | null, source: string | null = null, notes = '') => ({
  refId,
  ts,
  status,
  code,
  source,
  notes,
});

describe('loadLatestDexCodes', () => {
  it('ignora el renglón del inventario y muestra "último DEX" en las que el inventario pasó a bodega', async () => {
    const rows = [
      row('dex', '2026-12-17T15:00:00Z', 'cliente_no_disponible', '08'),
      row('dex', '2026-12-17T20:00:00Z', 'cliente_no_disponible', null, 'inventory'),
      row('inv', '2026-12-17T15:00:00Z', 'cliente_no_disponible', '08'),
      row('inv', '2026-12-17T20:00:00Z', 'en_bodega', null, 'inventory'),
      row('desemb', '2026-12-16T15:00:00Z', 'cliente_no_disponible', '08'),
      row('desemb', '2026-12-17T08:00:00Z', 'en_bodega', null),
    ];
    const db = { query: jest.fn(async () => rows) };
    const out = await loadLatestDexCodes(db, [
      { id: 'dex', status: 'cliente_no_disponible' },
      { id: 'inv', status: 'en_bodega' },
      { id: 'desemb', status: 'en_bodega' },
      { id: 'ruta', status: 'en_ruta' },
    ]);
    expect(out.get('dex')).toBe('08'); // antes: null (el renglón del inventario tapaba el código)
    expect(out.get('inv')).toBe('08'); // En bodega por inventario · último DEX 08
    expect(out.has('desemb')).toBe(false); // se desembarcó después: ya no es "último DEX"
    expect(out.has('ruta')).toBe(false);
  });
});
