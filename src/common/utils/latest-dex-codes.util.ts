import { isInventoryConfirmationRow } from '../inventory-movement.util';
/**
 * Código DEX (exceptionCode) del ÚLTIMO estatus de cada guía rechazada, en una
 * sola consulta por lote. Sustituye al patrón N+1 (una consulta por guía) que
 * tenían los listados de Monitoreo (ruta, consolidado, desembarque, historial).
 *
 * Solo consulta las guías cuyo estatus es DEX, o En bodega (por si el inventario la regresó a
 * bodega después de su DEX: así se ve "En bodega · último DEX 08"); las demás devuelven null.
 * Los renglones del inventario NO cuentan (no son movimiento y no traen código). Las F2 (chargeShipment) se buscan por
 * chargeShipmentId (antes se buscaban por shipmentId y nunca encontraban nada).
 */
export const DEX_STATUSES = [
  'rechazado',
  'no_entregado',
  'direccion_incorrecta',
  'cliente_no_encontrado',
  'cambio_fecha_solicitado',
  // Faltaban en la lista original (por eso DEX08 salía sin código):
  'cliente_no_disponible', // DEX08
  'restriccion_seguridad_ubicacion', // DEX05
  'no_se_pudo_recolectar_el_cobro', // DEX93
  'demora_en_entrega', // DEX84
];

interface Queryable {
  query(sql: string, params?: any[]): Promise<any[]>;
}

interface DexCandidate {
  id: string;
  status?: string | null;
}

const CHUNK = 1000;

async function fetchLatest(
  db: Queryable,
  ids: string[],
  col: 'shipmentId' | 'chargeShipmentId',
  out: Map<string, string | null>,
  bodegaIds: ReadonlySet<string>,
) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const placeholders = part.map(() => '?').join(',');
    const rows: any[] = await db.query(
      `SELECT ${col} AS refId, exceptionCode AS code, createdAt AS ts, status, source, notes
         FROM shipment_status
        WHERE ${col} IN (${placeholders})`,
      part,
    );
    const best = new Map<string, { ts: number; code: string | null; status: string }>();
    for (const r of rows) {
      if (isInventoryConfirmationRow(r)) continue; // el inventario no es movimiento ni trae código
      const id = String(r.refId);
      const ts = new Date(r.ts).getTime();
      const cur = best.get(id);
      if (!cur || ts > cur.ts) best.set(id, { ts, code: r.code ?? null, status: String(r.status ?? '') });
    }
    best.forEach((v, k) => {
      // En bodega: solo si lo último que le pasó (fuera del inventario) fue un DEX.
      if (bodegaIds.has(k) && !DEX_STATUSES.includes(v.status)) return;
      out.set(k, v.code);
    });
  }
}

/** Devuelve un Map id → exceptionCode (o null) para las guías normales y F2 dadas. */
export async function loadLatestDexCodes(
  db: Queryable,
  shipments: DexCandidate[],
  chargeShipments: DexCandidate[] = [],
): Promise<Map<string, string | null>> {
  const isDex = (s: DexCandidate) => !!s?.id && DEX_STATUSES.includes(String(s.status ?? ''));
  const isBodega = (s: DexCandidate) => !!s?.id && String(s.status ?? '') === 'en_bodega';
  const want = (s: DexCandidate) => isDex(s) || isBodega(s);
  const bodegaIds = new Set([...shipments, ...chargeShipments].filter(isBodega).map((s) => s.id));
  const normalIds = shipments.filter(want).map((s) => s.id);
  const chargeIds = chargeShipments.filter(want).map((s) => s.id);
  const out = new Map<string, string | null>();
  await Promise.all([
    normalIds.length ? fetchLatest(db, normalIds, 'shipmentId', out, bodegaIds) : null,
    chargeIds.length ? fetchLatest(db, chargeIds, 'chargeShipmentId', out, bodegaIds) : null,
  ]);
  return out;
}
