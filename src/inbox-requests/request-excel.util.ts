import * as ExcelJS from 'exceljs';

export const EXCEL_COLUMNS: { key: string; header: string; width: number }[] = [
  { key: 'guia', header: 'Guía', width: 18 }, { key: 'situacion', header: 'Situación', width: 16 }, { key: 'motivo', header: 'Motivo', width: 34 },
  { key: 'piden', header: 'Qué piden', width: 20 }, { key: 'sucursal', header: 'Sucursal', width: 18 },
  { key: 'estatusSistema', header: 'Estatus sistema', width: 20 }, { key: 'estatusFedex', header: 'Estatus FedEx', width: 20 },
  { key: 'registros', header: 'Registros', width: 10 }, { key: 'ruta', header: 'Ruta', width: 18 }, { key: 'chofer', header: 'Chofer', width: 24 },
  { key: 'telChofer', header: 'Tel. chofer', width: 15 }, { key: 'vehiculo', header: 'Vehículo', width: 14 }, { key: 'avisado', header: 'Chofer avisado', width: 16 },
  { key: 'destinatario', header: 'Destinatario', width: 26 }, { key: 'direccion', header: 'Dirección', width: 38 }, { key: 'cp', header: 'CP', width: 8 },
  { key: 'telCliente', header: 'Tel. cliente', width: 15 }, { key: 'vence', header: 'Vence', width: 16 }, { key: 'limite', header: 'Responder antes de', width: 18 },
];

/** Todo va como texto: las guías y teléfonos no deben volverse notación científica. */
export async function buildRequestExcel(rows: Record<string, string | number | null | undefined>[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Guías', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = EXCEL_COLUMNS;
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF15803D' } };
  for (const r of rows) ws.addRow(Object.fromEntries(EXCEL_COLUMNS.map((c) => [c.key, r[c.key] == null ? '' : String(r[c.key])])));
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: EXCEL_COLUMNS.length } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
