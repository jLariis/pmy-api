import { DEX_LABEL, EVENT_LABEL } from 'src/consolidador/logic/status-labels.util';

/** Descripciones que mandan FedEx y DHL (siempre en inglés) → español. Llave en minúsculas y sin punto final. */
const PHRASES: Record<string, string> = {
  // FedEx: recorrido
  'at local fedex facility': 'En instalación local de FedEx',
  'arrived at fedex hub': 'Llegó al centro de distribución de FedEx',
  'departed fedex hub': 'Salió del centro de distribución de FedEx',
  'shipment information sent to fedex': 'Información del envío enviada a FedEx',
  'at fedex origin facility': 'En instalación de origen de FedEx',
  'left fedex origin facility': 'Salió de la instalación de origen de FedEx',
  'at destination sort facility': 'En centro de clasificación de destino',
  'picked up': 'Recolectado',
  'on the way': 'En camino',
  'on fedex vehicle for delivery': 'En vehículo de FedEx para entrega',
  'processed by shipper and loaded in truck': 'Procesado por el remitente y cargado en el camión',
  // Entrega
  'delivered': 'Entregado',
  'delivered (respaldo del estatus)': 'Entregado (respaldo del estatus)',
  'delivered to a non-fedex clearance broker': 'Entregado a un agente aduanal ajeno a FedEx',
  'delivered to recipient at fedex facility': 'Entregado al destinatario en instalación de FedEx',
  'delivery updated': 'Entrega actualizada',
  'we received payment during delivery': 'Se recibió el pago durante la entrega',
  'ready for recipient pickup': 'Listo para que lo recoja el destinatario',
  'delivery option requested': 'Se solicitó una opción de entrega',
  'alternate delivery requested': 'Se solicitó una entrega alterna',
  'hold at location request accepted': 'Solicitud de retener en sucursal aceptada',
  'hold request received - check back later for shipment status': 'Solicitud de retención recibida',
  'shipment is being redirected as requested to fedex world service center': 'Se redirige a un centro de servicio FedEx, como se solicitó',
  'shipment is being redirected as requested to fedex facility': 'Se redirige a una instalación de FedEx, como se solicitó',
  // Excepciones y avisos
  'a trusted third-party vendor is on the way with your package': 'Un proveedor externo lleva el paquete en camino',
  'package at station, arrived after courier dispatch': 'En estación; llegó después de la salida del repartidor',
  'your package is expected to arrive on the scheduled delivery date': 'Se espera que llegue en la fecha programada',
  'your package may be late- local delivery restrictions': 'Puede retrasarse por restricciones locales de entrega',
  'package received after fedex cutoff': 'Recibido después de la hora límite de FedEx',
  'incorrect address': 'Dirección incorrecta',
  'delivery was refused by the recipient': 'El destinatario rechazó la entrega',
  'customer not available or business closed': 'Cliente no disponible o negocio cerrado',
  'customer not available or business closed - access is controlled by customer':
    'Cliente no disponible o negocio cerrado; el acceso lo controla el cliente',
  'business closed - no delivery attempt': 'Negocio cerrado; no se intentó la entrega',
  'a request was made to change this delivery date': 'Se solicitó cambiar la fecha de entrega',
  'package not delivered/not attempted': 'No entregado; no se intentó la entrega',
  'unacceptable or incompatible hazardous material': 'Material peligroso no aceptado o incompatible',
  'your package is over the size/weight limit': 'Excede el límite de tamaño o peso',
  'location not currently served by fedex': 'FedEx no da servicio en esa ubicación',
  'fedex holding package': 'FedEx tiene retenido el paquete',
  'we are working with the shipper to schedule your delivery': 'Se coordina con el remitente la fecha de entrega',
  'we have worked with the shipper to schedule your delivery': 'Fecha de entrega coordinada con el remitente',
  'returning package to shipper': 'En devolución al remitente',
  'return tracking number': 'Guía de devolución',
  // Aduana
  'package available for clearance': 'Disponible para trámite de aduana',
  'clearance in progress': 'Trámite de aduana en proceso',
  'international shipment release - import': 'Envío internacional liberado (importación)',
  'international shipment release - export': 'Envío internacional liberado (exportación)',
  'paperwork available for non-fedex broker': 'Documentos disponibles para el agente aduanal ajeno a FedEx',
  'held, cleared regulatory agency(s) after aircraft/truck departed':
    'Retenido; la autoridad lo liberó después de la salida del transporte',
  // DHL
  'forwarded to a third party agent': 'Entregado a un agente externo para su reparto',
  'further consignee information needed': 'Faltan datos del destinatario',
  'returned to shipper': 'Devuelto al remitente',
  'delivery not accepted': 'Entrega no aceptada',
  'delivery attempted but no response at consignee address': 'Se intentó la entrega; nadie respondió en el domicilio',
  'shipment is on hold': 'Envío detenido',
  'shipment arrived at incorrect facility. it will be sent to the correct destination for delivery':
    'Llegó a una instalación equivocada; se enviará al destino correcto',
};

/**
 * Nota de shipment_status como se muestra. `code` es la clave que ya sale aparte: si la nota empieza
 * con ella no se repite. Las notas que escribe el propio sistema ya vienen en español y pasan igual.
 */
export function carrierNoteEs(notes?: string | null, code?: string | null): string | null {
  const note = (notes ?? '').trim();
  if (!note) return null;
  const [, prefix, text] = /^(?:DHL: \w+ \/ )?(?:([A-Z0-9]{2,4}) - )?(.+)$/s.exec(note)!;
  const key = text.trim().replace(/\.$/, '').toLowerCase();
  const exception = (code ?? '').trim();
  if (key === 'delivery exception') return DEX_LABEL[exception || prefix] ?? 'Excepción de entrega';
  // Frase nueva de FedEx: al menos su clave dice en español de qué se trata.
  const es = PHRASES[key] ?? (prefix ? DEX_LABEL[prefix] ?? EVENT_LABEL[prefix] : undefined);
  if (!es) return note;
  return prefix && prefix !== exception ? `${prefix} · ${es}` : es;
}
