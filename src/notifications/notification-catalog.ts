import { Channel } from './notification.types';
import { NotificationCategory, NotificationSeverity } from 'src/entities/notification.entity';

export interface Presentation {
  category: NotificationCategory;
  icon: string;
  severity: NotificationSeverity;
  channels: Channel[];
}

/** Presentación por tipo de evento. La clave es el `type`. */
const CATALOG: Record<string, Partial<Presentation>> = {
  // ---- Soporte ----
  'ticket.creada':     { category: 'soporte', icon: 'life-buoy',     severity: 'info',    channels: ['bell', 'email', 'whatsapp'] },
  'ticket.asignado':   { category: 'soporte', icon: 'user-check',    severity: 'info',    channels: ['bell', 'email'] },
  'ticket.estado':     { category: 'soporte', icon: 'refresh-cw',    severity: 'info',    channels: ['bell', 'email'] },
  'ticket.comentario': { category: 'soporte', icon: 'message-square', severity: 'info',   channels: ['bell', 'email'] },
  'ticket.urgente':    { category: 'soporte', icon: 'alert-triangle', severity: 'warning', channels: ['bell', 'email', 'whatsapp'] },
  'ticket.sla_por_vencer': { category: 'soporte', icon: 'timer',      severity: 'warning', channels: ['bell', 'email'] },
  'ticket.primera_respuesta_vencida': { category: 'soporte', icon: 'clock-alert', severity: 'warning', channels: ['bell', 'email'] },
  'ticket.sla_vencido':{ category: 'soporte', icon: 'timer-off',      severity: 'error',   channels: ['bell', 'email', 'whatsapp'] },
  'ticket.prueba_canal':{ category: 'soporte', icon: 'bell-ring',     severity: 'info',    channels: ['bell'] },
  'ticket.por_aprobar': { category: 'soporte', icon: 'gavel',         severity: 'warning', channels: ['bell', 'email'] },
  'ticket.aprobado':    { category: 'soporte', icon: 'check-circle',   severity: 'info',    channels: ['bell', 'email'] },
  'ticket.rechazado_aprobacion': { category: 'soporte', icon: 'x-circle', severity: 'warning', channels: ['bell', 'email'] },
  'ticket.confirmado': { category: 'soporte', icon: 'badge-check',   severity: 'info',    channels: ['bell', 'email'] },
  'ticket.reabierto':  { category: 'soporte', icon: 'rotate-ccw',    severity: 'warning', channels: ['bell', 'email'] },
  // ---- Mantenimiento ----
  'mtto.oc_por_autorizar': { category: 'operacion', icon: 'gavel',        severity: 'warning', channels: ['bell', 'email'] },
  'mtto.oc_autorizada':    { category: 'operacion', icon: 'check-circle', severity: 'info',    channels: ['bell'] },
  'mtto.oc_rechazada':     { category: 'operacion', icon: 'x-circle',     severity: 'warning', channels: ['bell'] },
  'compras.solicitud_nueva':      { category: 'operacion', icon: 'shopping-cart', severity: 'info',    channels: ['bell', 'email'] },
  'compras.solicitud_autorizada': { category: 'operacion', icon: 'check-circle',  severity: 'info',    channels: ['bell', 'email', 'whatsapp'] },
  'compras.solicitud_rechazada':  { category: 'operacion', icon: 'x-circle',      severity: 'warning', channels: ['bell', 'email', 'whatsapp'] },
  'compras.solicitud_comprada':   { category: 'operacion', icon: 'package-check', severity: 'info',    channels: ['bell', 'email', 'whatsapp'] },
  'compras.solicitud_terminada':  { category: 'operacion', icon: 'badge-check',   severity: 'info',    channels: ['bell', 'email', 'whatsapp'] },
  // ---- Sesión ----
  'auth.login':        { category: 'sesion', icon: 'log-in',  severity: 'info', channels: ['bell'] },
  'auth.logout':       { category: 'sesion', icon: 'log-out', severity: 'info', channels: ['bell'] },
  // ---- Operación (módulos en vivo) ----
  'operacion.salidas_ruta': { category: 'operacion', icon: 'truck',      severity: 'info', channels: ['bell'] },
  'operacion.desembarques': { category: 'operacion', icon: 'package-open', severity: 'info', channels: ['bell'] },
  'operacion.consolidados': { category: 'operacion', icon: 'boxes',      severity: 'info', channels: ['bell'] },
  'operacion.devoluciones': { category: 'operacion', icon: 'undo-2',     severity: 'info', channels: ['bell'] },
  'operacion.recolecciones':{ category: 'operacion', icon: 'hand',       severity: 'info', channels: ['bell'] },
  'operacion.inventarios':  { category: 'operacion', icon: 'clipboard-list', severity: 'info', channels: ['bell'] },
  'operacion.cierre_ruta':  { category: 'operacion', icon: 'flag',       severity: 'info', channels: ['bell'] },
  'operacion.traslados':    { category: 'operacion', icon: 'arrow-left-right', severity: 'info', channels: ['bell'] },
  'operacion.paquetes_eliminados': { category: 'operacion', icon: 'package-x', severity: 'warning', channels: ['bell'] },
  'operacion.alertas':      { category: 'operacion', icon: 'alarm-clock', severity: 'warning', channels: ['bell'] },

  // ---- Tareas del día ----
  'tareas.paso_atrasado':  { category: 'operacion', icon: 'alarm-clock',    severity: 'warning', channels: ['bell'] },
  'tareas.paso_completo':  { category: 'operacion', icon: 'circle-check',   severity: 'info',    channels: ['bell'] },
  'tareas.resumen_dia':    { category: 'operacion', icon: 'list-checks',    severity: 'info',    channels: ['email'] },
  'tareas.inventario_final_pendiente': { category: 'operacion', icon: 'clipboard-list', severity: 'warning', channels: ['bell'] },
  'operacion.gastos':       { category: 'operacion', icon: 'receipt',    severity: 'info', channels: ['bell'] },
  // ---- Autorizaciones (borrado con aprobación) ----
  'aprobacion.solicitada': { category: 'operacion', icon: 'gavel',       severity: 'warning', channels: ['bell', 'email'] },
  'aprobacion.aprobada':   { category: 'operacion', icon: 'check-circle', severity: 'info',    channels: ['bell', 'email'] },
  'aprobacion.rechazada':  { category: 'operacion', icon: 'x-circle',     severity: 'warning', channels: ['bell', 'email'] },
};

const DEFAULT_PRESENTATION: Presentation = {
  category: 'operacion',
  icon: 'bell',
  severity: 'info',
  channels: ['bell'],
};

export function resolvePresentation(
  type: string,
  overrides: { category?: NotificationCategory; icon?: string; severity?: NotificationSeverity; channels?: Channel[] } = {},
): Presentation {
  const base = CATALOG[type] ?? {};
  return {
    category: overrides.category ?? base.category ?? DEFAULT_PRESENTATION.category,
    icon: overrides.icon ?? base.icon ?? DEFAULT_PRESENTATION.icon,
    severity: overrides.severity ?? base.severity ?? DEFAULT_PRESENTATION.severity,
    channels: overrides.channels ?? base.channels ?? DEFAULT_PRESENTATION.channels,
  };
}

/**
 * Puente auditoría→notificación: convierte el módulo de auditoría (string del
 * enum AuditModule, p.ej. 'salidas_ruta') + acción en un `type` de notificación.
 * Para operaciones usamos `operacion.<modulo>` como tipo genérico; el catálogo
 * se enriquece por módulo en Task 8.
 */
export function auditToNotificationType(module: string, action?: string): string {
  if (module === 'auth' && (action === 'login' || action === 'logout')) return `auth.${action}`;
  return `operacion.${module}`;
}
