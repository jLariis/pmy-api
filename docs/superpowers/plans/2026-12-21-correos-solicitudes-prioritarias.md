# Solicitudes prioritarias desde la Bandeja — plan de trabajo

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Convertir los correos sin consolidado en solicitudes con guías validadas, avisos por WhatsApp y seguimiento.

**Architecture:** Módulo nuevo `src/inbox-requests` con reglas puras (clasificar, registro vigente, situación, mensajes) y servicios
delgados. Un cron cada 2 min crea solicitudes de correos nuevos, revalida las abiertas y manda avisos pendientes; por eso no se toca
la creación de salidas a ruta. Los avisos salen por `SendLogService`.

**Tech Stack:** NestJS, TypeORM/MySQL, exceljs, Jest · Next.js, SWR, DataTable, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-correos-solicitudes-prioritarias-design.md`

## Global Constraints
- Una guía deja de hacerse solo si el sistema o FedEx la reporta entregada o devuelta a FedEx.
- Los avisos arrancan apagados; nunca se avisa de correos anteriores al encendido.
- Esta función nunca cambia el estatus de una guía ni borra registros. Consultas a FedEx: solo lectura.
- Toda tabla usa DataTable; filtros de página en OperationHeader. Hora de Hermosillo (UTC−7).
- En pruebas locales los avisos permanecen apagados. Commits locales, sin push.

## Review Focus
1. Duplicado "pendiente" de una guía ya entregada el mismo día → No se hace.
2. Guía devuelta en noviembre que volvió a llegar en diciembre → se atiende; el evento viejo de FedEx no cuenta.
3. "RE:" de un hilo cuyo historial cita guías viejas → solo cuentan las del mensaje nuevo; en "RV:" sí se lee lo reenviado.
4. Avisos "Envíos con Prioridad Alta en…" del propio sistema → nunca crean solicitud.
5. Falla el envío o el proceso corre dos veces → no se duplica el aviso y el fallido se reintenta.

## Tasks

### Task 1: Reglas de clasificación — `src/inbox-requests/request-rules.util.ts` (+spec)
Produces: `RequestType = 'entregar'|'regresar'|'localizar'|'aclarar'|'referencias'|'otro'`; `DEFAULT_RULES`;
`classifyRequest(subject, rules): RequestType|null`; `isSystemMail(subject): boolean`; `baseSubject(subject): string`;
`isReply(subject)`, `isForward(subject)`; `guidesInText(text): string[]`; `parseDeadline(text, receivedAt): Date|null`.
- [ ] Pruebas con asuntos y cuerpos reales (fallan) → implementar → pasan → commit.

### Task 2: Registro vigente y situación — `request-guide.util.ts` (+spec)
Produces: `GuideRecord`, `pickCurrent(records): { current, conflict, candidates }`;
`decideGuide({type, current, conflict, fedex}): { situation: 'atender'|'revisar'|'no_se_hace', reason }`; `isMaxPriority(type, situation)`.
- [ ] Pruebas de Review Focus 1 y 2, dos rutas, dos sucursales, DEX, FedEx caído → implementar → commit.

### Task 3: Mensajes, teléfono y Excel — `request-messages.util.ts`, `request-excel.util.ts` (+spec)
Produces: `toWhatsappNumber(raw): string|null`; `buildDriverMessage`, `buildManagerMessage`, `buildFollowUpMessage`; `buildRequestExcel(rows): Promise<Buffer>`.
- [ ] Pruebas → implementar → commit.

### Task 4: Tablas y servicio — entidades `inbox-request*.entity.ts`, migración 134, `inbox-requests.service.ts`
Consumes: tareas 1–2, `FedexStatusResolver.getLatestStatusBatch`. Produces: `syncNew()`, `refresh(id, {force})`, `refreshOpen()`.
Reenvíos autorizados en `InboxIngestService.ingestRaw`; las solicitudes salen de las vistas de "Para subir".
- [ ] Migración local, corrida contra correos reales con avisos apagados, commit.

### Task 5: Avisos — `request-notify.service.ts`, `SendLogService.whatsappDocumentTo`
Produces: `run(requestId)`; cada aviso reclama su fila antes de enviar (Review Focus 5).
- [ ] Pruebas con envío simulado → implementar → commit.

### Task 6: API y cron — `inbox-requests.controller.ts`, `inbox-requests.cron.ts`, módulo
`GET inbox-requests`, `GET :id`, `POST :id/validate|notify|resolve|subsidiary|type`, `POST :id/guides/:guideId/record`,
`GET :id/excel`, `GET|PUT settings`. Mismo permiso y alcance por sucursal que la Bandeja.

### Task 7: Frontend — lista, detalle y configuración en `components/bandeja-correos/requests/`
### Task 8: Monitoreo en vivo — `maxPriority` por guía en `live-v2/board`; franja, filtro, etiqueta, orden y pin
### Task 9: Verificación — jest, vitest, tsc, recorrido en navegador con datos locales y revisión de código

**Ejecución:** en esta sesión; el usuario aprobó pasar al plan y programar.
