# Solicitudes: "Respondida"

Estado: **aprobado y programado el 21/12/2026**. Maqueta: `docs/superpowers/mockups/correos-solicitudes-respondida.html`.

## Por qué
Las respuestas de nuestra gente a FedEx llegan a la Bandeja, pero se ignoran porque no las manda FedEx ni DHL. Base local, 30 días: 45 respuestas, todas con la guía en el asunto. 26 de 42 solicitudes tienen respuesta y 14 de las 22 abiertas ya están contestadas.

## Comportamiento
1. Un "RE:" de un correo propio, posterior a la solicitud, con el mismo asunto y alguna guía en común se une a esa solicitud. Si contesta varias, cuenta para todas. Si no coincide con ninguna, se ignora como hoy.
2. La solicitud pasa a **Respondida** (quién, cuándo, a tiempo o tarde) y deja de contar como límite vencido.
3. Si FedEx escribe después, vuelve a **Por responder** como "FedEx volvió a escribir". Un "gracias" también la regresa: lo decide una persona.
4. "Ya se respondió por otro medio": a mano, con nota, usuario y hora.
5. Cierre:
   - Entregar / Regresar / Localizar: responder no cierra ni quita prioridad máxima; se cierran como hoy, al entregarse o devolverse.
   - Aclarar / Referencias: se cierran solas a los N días de respondidas sin que FedEx escriba (3 por defecto, 0 = nunca).
6. Vistas: Por responder, Respondidas, Resueltas, Todas. El contador del encabezado cuenta solo Por responder.
7. La app no manda correos a FedEx.

## Datos (migración 135)
- `inbox_request`: `firstAnsweredAt`, `answeredAt` (datetime null), `answeredByName` (varchar 255 null), `reopenedAt` (datetime null; al reabrir, los días de cierre empiezan de nuevo). A tiempo = `firstAnsweredAt <= deadlineAt`; si FedEx vuelve a escribir, `firstAnsweredAt` se reinicia.
- `inbox_request_answer` (requestId, inboxMessageId null, answeredAt, byName, note): una respuesta puede ser de varias solicitudes; sin correo = marcada a mano con su nota.
- `inbox_request_settings`: `autoCloseDays` int default 3.
- `inbox_message` sin cambios: la respuesta sigue "ignorado" para Para subir, pero ahora guarda su texto.

## Correos ya recibidos
Las 45 respuestas guardadas no tienen texto. Al activar se unen las de solicitudes existentes por asunto, fecha y remitente, y su texto se vuelve a leer del buzón. Si ya no está ahí, sale "Texto no disponible".

## Fuera de alcance
Responder desde la app, reporte de tiempos de respuesta, respuestas desde Hotmail (se marcan a mano o se agrega ese correo a la lista).
