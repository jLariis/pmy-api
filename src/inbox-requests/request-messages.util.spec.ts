import * as ExcelJS from 'exceljs';
import { buildDriverMessage, buildManagerMessage, toWhatsappNumber } from './request-messages.util';
import { buildRequestExcel, EXCEL_COLUMNS } from './request-excel.util';

describe('toWhatsappNumber', () => {
  it('normaliza a 52 + 10 dígitos', () => {
    for (const p of ['6441234567', '(644) 123-4567', '526441234567', '+52 1 644 123 4567']) expect(toWhatsappNumber(p)).toBe('526441234567');
  });
  it('inválidos → null', () => {
    for (const p of [null, '', '123', '0000000000', '64412345678', 'sin tel']) expect(toWhatsappNumber(p)).toBeNull();
  });
});

const g = { trackingNumber: '385000000101', recipientName: 'Ana', recipientAddress: 'Calle 1', recipientZip: '23880' };

describe('mensajes', () => {
  it('chofer: cada tipo pide algo distinto', () => {
    const m = (type: any) => buildDriverMessage({ type, guides: [g], deadline: new Date('2026-12-21T23:00:00Z'), routeName: 'Centro', vehicle: 'PMY-10' });
    expect(m('entregar')).toContain('PRIORIDAD MÁXIMA');
    expect(m('entregar')).toContain('21/12 16:00');
    expect(m('regresar')).toContain('NO ENTREGAR');
    expect(m('localizar')).toContain('Confirma');
    expect(m('entregar')).toContain('385000000101');
  });
  it('encargado: solo menciona los grupos que existen', () => {
    const base = { subsidiaryName: 'Loreto', subject: 'RV: ALTA PRIORIDAD', type: 'entregar' as const, total: 3, deadline: null, link: 'https://x/y',
      notified: [{ driver: 'Beto', count: 2 }], noPhone: [], notNotified: [], waiting: [], missing: ['385000000105'], review: [], stopped: 0, staleRoute: [] };
    const m = buildManagerMessage(base);
    expect(m).toContain('Beto');
    expect(m).toContain('385000000105');
    expect(m).not.toContain('SIN teléfono');
    expect(m).not.toContain('responder antes');
    expect(m).toContain('https://x/y');
  });
});

it('el Excel guarda guías y teléfonos como texto', async () => {
  const buf = await buildRequestExcel([{ guia: '385000000101', telCliente: '6441234567', situacion: 'Se atiende' }]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const ws = wb.worksheets[0];
  expect(ws.getRow(1).cellCount).toBe(EXCEL_COLUMNS.length);
  expect(ws.getRow(2).getCell(1).value).toBe('385000000101');
});
