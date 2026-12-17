/**
 * Reporte de guías SIN un código de escaneo FedEx (67 = en vehículo para
 * entrega; 44 en las sucursales que lo usan). Lo usan Monitoreo y sus
 * reportes por consolidado, desembarque y ruta.
 *
 * Antes cada servicio cargaba la relación `statusHistory` completa (entidades
 * hidratadas) y filtraba en memoria, con 6 copias de la misma lógica. Aquí se
 * traen solo las columnas necesarias del historial en una consulta por lote.
 * La forma del resultado es la misma de antes.
 */
interface Queryable {
  query(sql: string, params?: any[]): Promise<any[]>;
}

interface ScanRow {
  code: string | null;
  ts: Date;
}

const CHUNK = 1000;

async function loadHistory(
  db: Queryable,
  ids: string[],
  col: 'shipmentId' | 'chargeShipmentId',
  out: Map<string, ScanRow[]>,
) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const rows: any[] = await db.query(
      `SELECT ${col} AS refId, exceptionCode AS code, timestamp AS ts
         FROM shipment_status
        WHERE ${col} IN (${part.map(() => '?').join(',')})`,
      part,
    );
    for (const r of rows) {
      const id = String(r.refId);
      if (!out.has(id)) out.set(id, []);
      out.get(id)!.push({ code: r.code ?? null, ts: r.ts });
    }
  }
}

export async function buildMissingScanCodeReport(
  db: Queryable,
  shipments: any[],
  chargeShipments: any[],
  code: '67' | '44',
) {
  const history = new Map<string, ScanRow[]>();
  await Promise.all([
    shipments.length ? loadHistory(db, shipments.map((s) => s.id), 'shipmentId', history) : null,
    chargeShipments.length ? loadHistory(db, chargeShipments.map((s) => s.id), 'chargeShipmentId', history) : null,
  ]);

  const missing: any[] = [];
  for (const shipment of [...shipments, ...chargeShipments]) {
    const rows = history.get(shipment.id) ?? [];
    if (!rows.length) {
      missing.push({
        trackingNumber: shipment.trackingNumber,
        currentStatus: shipment.status,
        statusHistoryCount: 0,
        exceptionCodes: [],
        firstStatusDate: null,
        lastStatusDate: null,
        comment: 'Sin historial de estados',
      });
      continue;
    }
    if (rows.some((r) => r.code === code)) continue;

    const sorted = [...rows].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
    const codes = sorted.map((r) => r.code).filter((c) => c !== null && c !== undefined);
    missing.push({
      trackingNumber: shipment.trackingNumber,
      recipientAddress: shipment.recipientAddress,
      recipientName: shipment.recipientName,
      recipientCity: shipment.recipientCity,
      recipientZip: shipment.recipientZip,
      currentStatus: shipment.status,
      commitDateTime: shipment.commitDateTime,
      statusHistoryCount: sorted.length,
      exceptionCodes: [...new Set(codes)],
      firstStatusDate: sorted[0]?.ts,
      lastStatusDate: sorted[sorted.length - 1]?.ts,
      comment: `No tiene exceptionCode ${code}`,
    });
  }

  return { count: missing.length, shipments: missing };
}
