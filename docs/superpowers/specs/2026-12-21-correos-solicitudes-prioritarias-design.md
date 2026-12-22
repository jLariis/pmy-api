# Solicitudes prioritarias desde la Bandeja de correos — diseño

**Estado:** aprobado por el usuario el 2026-12-21.
**Maqueta:** `docs/superpowers/mockups/correos-solicitudes.html` (datos ficticios).

## Para qué
FedEx manda correos que no traen consolidados, sino peticiones sobre guías concretas ("ALTA PRIORIDAD",
"APOYO ENTREGA", "ACTUALIZACION GUIA"…). Hoy quedan mezclados con los archivos por subir. Se quiere que cada uno
llegue a la sucursal correcta, que el chofer y los encargados se enteren por WhatsApp y que las guías se sigan
hasta resolverse.

**No incluye:** responder a FedEx, cambiar estatus de guías, ni modificar el flujo de subida de consolidados.

## Pantallas
- **Encabezado (OperationHeader):** selector `Para subir | Solicitudes`, búsqueda, filtros, sucursal y fechas.
- **Lista (DataTable):** busca por guía, asunto o remitente; filtra por qué piden, estado, sucursal y fechas. Vistas:
  Abiertas, Resueltas, Todas. Un hilo de respuestas es una sola fila.
- **Detalle:** tabla de guías con búsqueda (guía, ruta, chofer) y filtros (situación, estatus, aviso). Columnas:
  situación, prioridad, estatus en el sistema, estatus en FedEx, ruta/chofer/vehículo y aviso. Botón "Validar de nuevo".
- **Monitoreo en vivo:** franja con conteos, filtro, etiqueta en la ruta, guía primero en la lista y pin rojo.
- **Configuración:** avisos, palabras que clasifican, remitentes autorizados.

## Qué correo es solicitud
1. No trae archivo ni consolidado por subir, y no es PREALERTA ni CARGA.
2. Su asunto coincide con una regla de clasificación, o menciona guías. Si no se puede clasificar: "Por revisar".
3. Viene de FedEx o DHL, o de un remitente propio autorizado (reenvíos "RV:"). Se excluyen siempre los avisos
   generados por el propio sistema ("Envíos con Prioridad Alta en…") para no crear un ciclo.

| Tipo | Ejemplo de asunto | Al chofer |
|---|---|---|
| Entregar ya | ALTA PRIORIDAD, APOYO ENTREGA, AGILIZAR | "Entrega primero" |
| Regresar, no entregar | REGRESO A BODEGA, RETORNO | "No entregar, regresa a bodega" |
| Localizar guía | ACTUALIZACION GUIA / ESCANEO | "Confirma dónde está" |
| Aclarar entrega | POD NO RECONOCIDO | No se le avisa |
| Dar referencias | REFERENCIAS | No se le avisa |

**Sucursal:** la mayoritaria entre los registros vigentes de sus guías; si no hay, el detector actual. Empate o sin
datos: la confirma una persona y mientras no sale ningún aviso. DHL conserva su regla (Bodega Obregon).

## Validación de cada guía
### 1. Registro vigente (guías repetidas)
Se busca en paquetes y cargas (F2), y cada guía aparece una sola vez:
1. Se toma el **viaje más reciente**: los registros del día de alta más nuevo. Los anteriores no cuentan
   (una guía devuelta en noviembre pudo volver a llegar en diciembre).
2. Si alguno de ese viaje está entregado o devuelto, la guía está terminada: un duplicado que quedó "pendiente" no la revive.
3. Si no, se usa el que esté en una salida abierta; si ninguno, el creado al último.
4. Si dos están en salidas abiertas distintas, o en sucursales distintas: **Por revisar**. No se avisa a nadie hasta elegir.

Los demás registros se muestran al desplegar; no se borran ni se modifican. La prioridad se marca solo en el vigente.

### 2. FedEx
Se consulta por lotes con `FedexStatusResolver` (solo lectura). Una guía **no se hace** solo si el sistema **o** FedEx
la reporta:
- **Entregada:** `entregado`, `entregado_por_fedex`, `entregado_en_bodega`.
- **Devuelta:** `devuelto_a_fedex`, `retorno_abandono_fedex` (incluido por propuesta: el sistema ya lo trata como final).

Cualquier otro estatus, incluidos los DEX, se sigue atendiendo. Un evento de FedEx anterior al alta del registro vigente
es de un viaje pasado y no cuenta. Si sistema y FedEx difieren se muestran ambos; esta función no corrige el estatus.

- **Excepciones:** "Aclarar entrega" y "Dar referencias" se atienden aunque la guía esté entregada.
- **FedEx no responde:** se reintenta hasta 10 minutos; después se usa el sistema y se muestra "FedEx sin respuesta".
- **Cuándo se valida:** al llegar, antes de cada WhatsApp, cada 10 minutos mientras siga abierta y con el botón.
- **DHL:** se valida solo contra el sistema en esta etapa.

## Prioridad
Las guías que se atienden pasan a `priority = alta`. **MÁXIMA** no es otro valor del campo: se deriva de pertenecer a una
solicitud abierta, así los recálculos por fecha no la borran. No se marca en "Aclarar entrega" ni "Dar referencias".

## Avisos
- **Chofer:** automático si la guía se atiende, va en salida abierta y el tipo es claro. Un mensaje por chofer y solicitud.
  Si sale a ruta después, se avisa entonces. Al número de 10 dígitos se le agrega 52. Sin teléfono válido: se avisa al encargado.
- **Encargados:** números, grupos y usuarios de Alertas operativas de la sucursal; si no hay, los grupos generales.
  Incluye resumen, enlace y Excel con todas las guías, también las que no se hacen y por qué.
- **Seguimiento:** aviso al encargado si hay DEX o falta 1 h para el límite escrito en el correo. Una vez por motivo.
- No se repite un aviso por reproceso o respuestas del hilo; una guía nueva en el hilo sí se avisa.
- Todo pasa por `SendLogService` (historial, y en desarrollo va al número de prueba). Falta agregarle envío de documentos.
- WhatsApp desconectado: queda "No enviado", se reintenta y se notifica por campana.

**Excel:** guía, situación, qué piden, sucursal, estatus sistema, estatus FedEx, registros, ruta, chofer, teléfono, vehículo,
avisado, destinatario, dirección, CP, teléfono del cliente, vence, responder antes de.

## Cuándo se resuelve
Entregar/localizar: todas sus guías entregadas o devueltas. Regresar: en bodega o devueltas. Aclarar/referencias: a mano.
Cualquiera se puede marcar resuelta con una nota.

## Datos (una migración nueva)
- `inbox_request`: correo, hilo, tipo, sucursal, límite, estado, resuelta por/cuándo/nota.
- `inbox_request_guide`: guía, registro vigente, situación y motivo, estatus de sistema y FedEx con hora, salida, avisos.
  Única por solicitud y guía.
- `inbox_request_settings`: interruptores, reglas de clasificación, remitentes autorizados.
- Origen `solicitud` en el historial de envíos y plantillas nuevas en `whatsapp_templates`.

Los avisos arrancan **apagados** en producción y no se envían para correos anteriores al encendido.

## Enfoques considerados
1. **Entidad propia de solicitud (propuesto):** seguimiento, repetidas y avisos sin duplicar. Más tablas.
2. **Agregar un cuarto valor de prioridad y usar solo el correo:** menos trabajo, pero se pierde al recalcular y no hay seguimiento.
3. **Aprobar a mano cada aviso:** más control, pero el chofer se entera tarde. Queda como interruptor.

## Pruebas
Clasificación con asuntos reales; repetidas (mismo día con y sin ruta, viaje anterior devuelto, duplicado pendiente de una
entregada, dos rutas); cada combinación sistema/FedEx; FedEx caído; no repetir avisos; ciclo de correos propios; sin teléfono.

## Pendientes
- Ajustar la lectura con el correo real "RV: ALTA PRIORIDAD" (el cuerpo de los reenvíos hoy no se guarda).
- Confirmar columnas del Excel.
- Monitoreo en vivo es solo de superadmin: los encargados darán seguimiento en Solicitudes.
- Capturar encargados por sucursal y teléfonos de choferes.
