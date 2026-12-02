import { Shipment } from 'src/entities/shipment.entity';
import { ParsedShipmentDto } from 'src/shipments/dto/parsed-shipment.dto';

/**
 * Lógica PURA de la corrección de paquetes mal subidos (p. ej. consolidados
 * donde el "pegar FedEx" no guardó la dirección). Reutiliza los mismos campos
 * que reconoce el parser de FedEx (`parseDynamicSheet` + `getHeaderIndexMap`):
 * aquí solo decidimos QUÉ celda está "vacía/placeholder" y QUÉ valor nuevo es
 * usable, para proponer un diff viejo→nuevo. No toca la BD.
 */

/** Campos corregibles (los mismos que mapea el reconocedor de FedEx). */
export const CORRECTABLE_FIELDS = [
  'recipientName',
  'recipientAddress',
  'recipientCity',
  'recipientZip',
  'recipientPhone',
] as const;

export type CorrectableField = (typeof CORRECTABLE_FIELDS)[number];

/** Etiquetas en español para la vista previa (las usa el front si quiere). */
export const FIELD_LABELS: Record<CorrectableField, string> = {
  recipientName: 'Nombre',
  recipientAddress: 'Dirección',
  recipientCity: 'Ciudad',
  recipientZip: 'CP',
  recipientPhone: 'Teléfono',
};

/**
 * Placeholders que `parseDynamicSheet` escribe cuando la columna no vino o no se
 * reconoció. Un campo con uno de estos valores (o vacío) se considera "faltante".
 * Se comparan normalizados (minúsculas, sin acentos, sin espacios de sobra).
 */
const PLACEHOLDERS: Record<CorrectableField, string[]> = {
  recipientName: ['sin nombre'],
  recipientAddress: ['sin direccion'],
  recipientCity: ['sin ciudad'],
  recipientZip: ['n/a', 'na'],
  recipientPhone: ['sin telefono'],
};

/** minúsculas + sin acentos + colapsa espacios. */
function norm(v: unknown): string {
  return String(v ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** ¿El valor (viejo o nuevo) está vacío o es un placeholder para ese campo? */
export function isMissingValue(field: CorrectableField, value: unknown): boolean {
  const n = norm(value);
  if (n === '') return true;
  return PLACEHOLDERS[field].includes(n);
}

/** Igualdad "suave": ignora mayúsculas, acentos y espacios de sobra. */
function sameValue(a: unknown, b: unknown): boolean {
  return norm(a) === norm(b);
}

export interface FieldChange {
  old: string;
  new: string;
}

/**
 * Calcula el diff de UNA guía contra la fila re-parseada del Excel.
 *
 * Reglas:
 *  - Solo propone un campo si el valor NUEVO es usable (no vacío, no placeholder).
 *  - Por defecto (`overwrite = false`) solo rellena campos cuyo valor VIEJO esté
 *    vacío/placeholder; con `overwrite = true` también reemplaza celdas con datos.
 *  - Nunca propone un cambio "no-op" (viejo y nuevo equivalentes).
 */
export function computeFieldChanges(
  shipment: Pick<Shipment, CorrectableField>,
  parsed: Partial<Record<CorrectableField, unknown>> | ParsedShipmentDto,
  overwrite = false,
): Partial<Record<CorrectableField, FieldChange>> {
  const changes: Partial<Record<CorrectableField, FieldChange>> = {};

  for (const field of CORRECTABLE_FIELDS) {
    const rawNew = (parsed as any)[field];
    // Sin valor nuevo usable → no hay nada que corregir.
    if (isMissingValue(field, rawNew)) continue;

    const oldValue = (shipment as any)[field];
    const oldMissing = isMissingValue(field, oldValue);

    // Modo seguro: solo celdas faltantes. Modo sobrescribir: también las llenas.
    if (!overwrite && !oldMissing) continue;

    // No proponer cambios equivalentes.
    if (sameValue(oldValue, rawNew)) continue;

    changes[field] = { old: String(oldValue ?? ''), new: String(rawNew).trim() };
  }

  return changes;
}

/** Lista de campos faltantes de una guía (para marcarla en la tabla). */
export function missingFieldsOf(shipment: Pick<Shipment, CorrectableField>): CorrectableField[] {
  return CORRECTABLE_FIELDS.filter((f) => isMissingValue(f, (shipment as any)[f]));
}
