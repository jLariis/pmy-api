import { carrierNoteEs } from './carrier-note.util';
import { buildCarrierEvents } from './package-dossier.util';

describe('carrierNoteEs', () => {
  it.each([
    ['Delivered', null, 'Entregado'],
    ['OD - On FedEx vehicle for delivery', null, 'OD · En vehículo de FedEx para entrega'],
    ['67 - A trusted third-party vendor is on the way with your package.', '67', 'Un proveedor externo lleva el paquete en camino'],
    ['DHL: failure / BA - Further consignee information needed', null, 'BA · Faltan datos del destinatario'],
    ['Delivery exception', '03', 'Dirección incorrecta'],
    ['Delivery exception', null, 'Excepción de entrega'],
    ['PU - Some new wording', null, 'PU · Recolectado'],
    ['Registrado como Ocurre en bodega', null, 'Registrado como Ocurre en bodega'],
    ['', null, null],
  ])('%s (%s) → %s', (note, code, expected) => expect(carrierNoteEs(note, code)).toBe(expected));

  it('el historial de la paquetería sale en español', () => {
    const [e] = buildCarrierEvents([{ status: 'cliente_no_disponible', exceptionCode: '08', notes: '08 - Customer not available or business closed' }]);
    expect(e.description).toBe('Cliente no disponible o negocio cerrado');
  });
});
