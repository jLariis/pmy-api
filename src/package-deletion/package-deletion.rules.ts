/**
 * Reglas PURAS de "Eliminar paquetes": qué tablas dependen de un paquete (`shipment`) o guía de
 * carga (`charge_shipment`), en qué orden se borran, qué se anula en lugar de borrar y qué bloquea.
 * El servicio solo ejecuta esta lista dentro de una transacción.
 */

export type PackageType = 'shipment' | 'charge_shipment';

export interface Dependency {
  /** Tabla en la BD. */
  table: string;
  /** Nombre en llano para la pantalla. */
  label: string;
  /** Columna que apunta al paquete (null = esta tabla no aplica a ese tipo). */
  column: Record<PackageType, string | null>;
  /** delete: se borra · annul: `active = 0` (ingresos) · block: si hay alguna, no se elimina. */
  action: 'delete' | 'annul' | 'block';
  /** Filtro extra (SQL) para contar/borrar solo las filas que aplican. */
  where?: string;
}

/**
 * En ORDEN de borrado: primero las tablas con FK sin cascada (`package_dispatch_history`,
 * `shipment_remittance`) y el resto; el paquete va al final.
 */
export const DEPENDENCIES: Dependency[] = [
  { table: 'devolution', label: 'Devoluciones', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'block', where: 'undoneAt IS NULL' },
  { table: 'devolution', label: 'Devoluciones deshechas', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete', where: 'undoneAt IS NOT NULL' },
  { table: 'package_dispatch_history', label: 'Registros en salida a ruta', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'package_dispatch_change', label: 'Cambios en salida a ruta', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'shipment_remittance', label: 'Remisiones', column: { shipment: 'shipmentId', charge_shipment: null }, action: 'delete' },
  { table: 'route_closure_package', label: 'Renglones de cierre de ruta', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'route_closure_manual_status', label: 'Estatus manuales de cierre', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'route_closure_pod_packages', label: 'POD de cierre de ruta', column: { shipment: 'shipment_id', charge_shipment: null }, action: 'delete' },
  { table: 'route_closure_returned_packages', label: 'Devueltos en cierre de ruta', column: { shipment: 'shipment_id', charge_shipment: null }, action: 'delete' },
  { table: 'shipment_status', label: 'Eventos de estatus', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'inventory_shipment', label: 'Inventarios', column: { shipment: 'shipmentId', charge_shipment: null }, action: 'delete' },
  { table: 'inventory_charge_shipments', label: 'Inventarios', column: { shipment: null, charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'daily_ld', label: 'LD diario', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'for-pick-up', label: 'Para recolección', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'package_transfer', label: 'Traspasos', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'warehouse_delivery', label: 'Entregas en bodega', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'tracking_sync_observation', label: 'Observaciones de rastreo', column: { shipment: 'shipmentId', charge_shipment: null }, action: 'delete' },
  { table: 'tracking_sync_income_observation', label: 'Observaciones de ingreso', column: { shipment: 'shipmentId', charge_shipment: null }, action: 'delete' },
  { table: 'payment', label: 'Pagos (COD)', column: { shipment: 'shipmentId', charge_shipment: 'chargeShipmentId' }, action: 'delete' },
  { table: 'income', label: 'Ingresos', column: { shipment: 'shipmentId', charge_shipment: null }, action: 'annul', where: 'active = 1' },
];

/** Dependencias que aplican a un tipo de paquete, con su columna resuelta. */
export function dependenciesFor(type: PackageType): (Dependency & { col: string })[] {
  return DEPENDENCIES.filter((d) => d.column[type]).map((d) => ({ ...d, col: d.column[type]! }));
}

/** Llave estable de una dependencia (la misma tabla puede aparecer con filtros distintos). */
export const depKey = (d: Pick<Dependency, 'table' | 'action'>) => `${d.table}:${d.action}`;

/** Motivo por el que no se puede eliminar, o null. */
export function blockReason(counts: Record<string, number>): string | null {
  const dev = counts[depKey({ table: 'devolution', action: 'block' })] ?? 0;
  if (dev > 0) return `Tiene ${dev === 1 ? 'una devolución registrada' : `${dev} devoluciones registradas`}. Deshazla primero desde Devoluciones.`;
  return null;
}

/** Resumen en llano de lo que depende del paquete: "1 salida · 4 eventos · 1 ingreso". */
export function describeDependencies(type: PackageType, counts: Record<string, number>): string {
  const short: Record<string, [string, string]> = {
    package_dispatch_history: ['salida', 'salidas'],
    shipment_status: ['evento', 'eventos'],
    route_closure_package: ['cierre', 'cierres'],
    inventory_shipment: ['inventario', 'inventarios'],
    inventory_charge_shipments: ['inventario', 'inventarios'],
    payment: ['pago', 'pagos'],
    income: ['ingreso', 'ingresos'],
    package_transfer: ['traspaso', 'traspasos'],
  };
  const parts: string[] = [];
  let others = 0;
  for (const d of dependenciesFor(type)) {
    if (d.action === 'block') continue;
    const n = counts[depKey(d)] ?? 0;
    if (!n) continue;
    const s = short[d.table];
    if (s) parts.push(`${n} ${n === 1 ? s[0] : s[1]}`);
    else others += n;
  }
  if (others) parts.push(`${others} más`);
  return parts.length ? parts.join(' · ') : 'Nada más';
}

/** Mínimo de caracteres del motivo (igual que las solicitudes de consolidado). */
export const MIN_REASON = 10;

/** Separa guías pegadas (líneas, comas, espacios, tabuladores); sin vacías ni repetidas. */
export function parseTrackingNumbers(raw: string | string[]): string[] {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;]+/);
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))];
}
