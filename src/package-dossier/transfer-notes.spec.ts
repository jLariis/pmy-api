import { findTransferOutbound, TRANSFER_NOTE } from './transfer-notes';

const outbound = (createdAt: string, ids: string[]) => ({ createdAt: new Date(createdAt), shipments: ids.map((id) => ({ id })) }) as any;
const at = new Date('2026-12-19T16:53:04Z');

describe('transfer-notes', () => {
  it('reconoce la nota de transferencia entre bodegas', () => {
    expect(TRANSFER_NOTE.test('Transferencia en ruta hacia sucursal destino')).toBe(true);
    expect(TRANSFER_NOTE.test('Salida a ruta')).toBe(false);
  });

  it('encuentra la salida con el reloj de MySQL en UTC o en Hermosillo', () => {
    expect(findTransferOutbound([outbound('2026-12-19T16:53:03Z', ['a'])], 'a', at)).toBeDefined();
    expect(findTransferOutbound([outbound('2026-12-19T09:53:03Z', ['a'])], 'a', at)).toBeDefined();
  });

  it('no toma una salida de otra hora ni una que no trae la guía', () => {
    expect(findTransferOutbound([outbound('2026-12-19T13:00:00Z', ['a'])], 'a', at)).toBeUndefined();
    expect(findTransferOutbound([outbound('2026-12-19T16:53:03Z', ['b'])], 'a', at)).toBeUndefined();
  });
});
