/**
 * Código DEX (exceptionCode) del ÚLTIMO estatus de cada guía rechazada, en una
 * sola consulta por lote. Sustituye al patrón N+1 (una consulta por guía) que
 * tenían los listados de Monitoreo (ruta, consolidado, desembarque, historial).
 *
 * Solo consulta las guías cuyo estatus es DEX (las demás devuelven null). Las F2 (chargeShipment) se buscan por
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
) {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const placeholders = part.map(() => '?').join(',');
    const rows: any[] = await db.query(
      `SELECT ${col} AS refId, exceptionCode AS code, createdAt AS ts
         FROM shipment_status
        WHERE ${col} IN (${placeholders})`,
      part,
    );
    const best = new Map<string, { ts: number; code: string | null }>();
    for (const r of rows) {
      const id = String(r.refId);
      const ts = new Date(r.ts).getTime();
      const cur = best.get(id);
      if (!cur || ts > cur.ts) best.set(id, { ts, code: r.code ?? null });
    }
    best.forEach((v, k) => out.set(k, v.code));
  }
}

/** Devuelve un Map id → exceptionCode (o null) para las guías normales y F2 dadas. */
export async function loadLatestDexCodes(
  db: Queryable,
  shipments: DexCandidate[],
  chargeShipments: DexCandidate[] = [],
): Promise<Map<string, string | null>> {
  const isDex = (s: DexCandidate) => !!s?.id && DEX_STATUSES.includes(String(s.status ?? ''));
  const normalIds = shipments.filter(isDex).map((s) => s.id);
  const chargeIds = chargeShipments.filter(isDex).map((s) => s.id);
  const out = new Map<string, string | null>();
  await Promise.all([
    normalIds.length ? fetchLatest(db, normalIds, 'shipmentId', out) : null,
    chargeIds.length ? fetchLatest(db, chargeIds, 'chargeShipmentId', out) : null,
  ]);
  return out;
}
