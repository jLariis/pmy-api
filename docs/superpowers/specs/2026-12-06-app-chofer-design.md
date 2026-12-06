# App Chofer PMY — Documento de diseño

- **Fecha:** 2026-12-06
- **Autor:** Javier Laris (con Claude)
- **Estado:** Aprobado 2026-12-06 — listo para planear
- **Alcance de esta versión:** Fase 1 (informativa + GPS pasivo + cruce geocerca/FedEx). "Cierre de rutas" y funciones futuras quedan fuera.

---

## 1. Intención y el porqué

PMY es contratista de última milla para FedEx/DHL. Hoy no existe ninguna herramienta
propia para el chofer en ruta, y eso provoca dos dolores concretos que este proyecto
busca resolver:

1. **No se puede medir el rendimiento del chofer** (eficiencia / eficacia / tiempos).
   Es el dolor #1 y hoy es prácticamente imposible: la única señal de avance es el
   estatus que FedEx expone por su API de tracking, que es indirecto y tardío.
2. **A los choferes se les pasa registrar el POD / DEX** en la app de FedEx, y al
   personal de oficina le cuesta trabajo detectarlo y monitorearlo. Salen "a ciegas".

Además, el tablero actual **"Monitoreo de Rutas"** (super-admin, en `app-pmy`) **infiere**
la posición del chofer a partir de la API de tracking de FedEx (caché ~75s). Es una
aproximación, no la posición real.

La idea es una app para el chofer que, **sin pedirle trabajo extra**, aporte la señal
que hoy falta: su **ubicación real por GPS**. Esa señal alimenta el backend compartido
(`pmy-api`), mejora el tablero de monitoreo con posición real, permite **medir
rendimiento** y habilita un **cruce automático** entre "el chofer estuvo en el domicilio"
(geocerca) y "FedEx registró POD/DEX" para cazar las entregas sin escanear — todo
pasivo, sin que el chofer toque nada.

### Por qué "solo informativa" (Opción A)

El POD y el DEX **se seguirán registrando en la app de FedEx**, como hoy. No existe API
de FedEx que permita escribir POD/DEX desde fuera, y clonar / aprovechar la APK de FedEx
está descartado por copyright (ya se validó que no es viable). Por eso la app del chofer
**no reemplaza** nada del flujo de FedEx: es un **espejo informativo** de su ruta más una
fuente de GPS. El valor para el chofer es ver su ruta, prioridades y avisos en un solo
lugar; el valor para PMY es la señal de GPS y el monitoreo.

---

## 2. Objetivos, no-objetivos y anti-objetivos

### Objetivos (Fase 1)
- Mostrar al chofer **su(s) ruta(s) asignada(s)** del día: paradas, prioridades, estatus,
  y un mapa que le ayude a ubicarse.
- Capturar **GPS en segundo plano** desde el teléfono de la empresa, de forma confiable,
  y enviarlo a `pmy-api`.
- Alimentar el tablero **"Monitoreo de Rutas"** con **posición real** en lugar de inferida.
- Sentar la base para **medir rendimiento** (tiempos por parada, distancia, tiempo en
  ruta, paradas/hora, etc.).
- **Cruce geocerca ↔ FedEx:** detectar "el chofer estuvo en el domicilio N minutos pero
  FedEx no reporta POD/DEX" y levantar una alerta, sin acción del chofer.
- Permitir que el personal, **desde la app que ya existe (`app-pmy`)**, mande
  avisos/notificaciones al chofer.

### No-objetivos (ahora; posible futuro)
- **Cierre de rutas** desde la app (se diseñará aparte más adelante).
- Que el chofer registre POD/DEX, firmas, fotos o cualquier captura. Eso vive en FedEx.
- Navegación turn-by-turn propia (el mapa es de ubicación/orientación, no GPS de manejo).
- Publicación en Google Play.

### Anti-objetivos (harían fracasar el proyecto aunque "funcione")
- Que la app **pida trabajo extra al chofer**. Si el chofer tiene que tocar algo por
  cada parada, el proyecto falló.
- Que el GPS **no sea confiable en segundo plano** (que el SO mate el servicio y se
  pierdan horas de ruta). Un tablero con huecos es peor que el actual.
- Que el chofer sienta que lo "vigilan" de forma intrusiva o que la app le **drene la
  batería** hasta volver el teléfono inservible en ruta.
- Que **duplique** lógica/entidades que ya viven en `pmy-api` (rutas, salidas,
  choferes) en lugar de reusarlas.

---

## 3. Restricciones

- **Backend compartido:** todo pasa por `pmy-api` (NestJS / TypeORM / MySQL). No se crea
  un backend nuevo. La app consume y reusa las entidades existentes (`Driver`,
  `PackageDispatch`, `Route`, `Vehicle`, `Shipment`).
- **Repositorio nuevo e independiente para la app del chofer**, en una carpeta **hermana**
  dentro de `D:\PMY`, **fuera** de `pmy-api` y de `app-pmy`.
  - Nombre propuesto (mi decisión, corregible): **`D:\PMY\app-chofer-pmy`** — git repo
    propio, siguiendo la convención `pmy-api` / `app-pmy`.
- **Plataforma:** React Native + Expo (TypeScript), para alinear con el stack TS del
  equipo y reusar un solo lenguaje.
- **Distribución:** **APK privada de la empresa, instalada directo (sideload)** en
  teléfonos **propiedad de la empresa**. **No** Google Play. Implica:
  - **Actualizador propio dentro de la app** (no hay auto-update de Play).
  - **Configuración por dispositivo una sola vez:** permiso de ubicación "Permitir
    siempre", exención de optimización de batería, "orígenes desconocidos", y la
    notificación persistente del servicio en primer plano (obligatoria en Android 14+).
  - **Custodia del keystore** de firma por parte de PMY.
- **Autenticación de choferes es NUEVA.** Hoy `Driver` **no** tiene login ni vínculo con
  `User`. Hay que crear ese vínculo para que (a) cada chofer vea **solo** su ruta y
  (b) el GPS quede **atribuido** al chofer correcto.
- **Identidad visual:** misma familia que `app-pmy` — rojo/ámbar/crema de marca,
  tipografía Manrope, profundidad (sombras, tarjetas redondeadas), y **réplica del loader
  oficial** (`PmyLoader` / venado) en RN. Nada que se vea "de otra app".
- **FedEx:** no se clona, no se ingeniería-inversa, no se escribe POD/DEX. Solo se **lee**
  estatus vía la API de tracking que `pmy-api` ya usa.
- **Privacidad:** el GPS del chofer es dato sensible de personal; se captura solo en
  jornada/ruta activa y se usa para operación y rendimiento, no fuera de eso.

---

## 4. Enfoques considerados

### Sobre el alcance funcional
- **A — Espejo informativo + GPS pasivo + cruce geocerca/FedEx.** El chofer no captura
  nada; FedEx sigue igual; PMY gana GPS real, monitoreo y medición. **(ELEGIDA.)**
- **B — El chofer confirma cada parada (un toque por entrega).** Daría señal más limpia
  que el GPS, pero **viola un anti-objetivo** (trabajo extra al chofer) y el usuario ya
  la rechazó explícitamente. Descartada.
- **C — Reemplazar el flujo de FedEx (POD/DEX en nuestra app).** Imposible: no hay API de
  escritura de FedEx y la APK está protegida por copyright. Descartada.

### Sobre la plataforma
- **RN + Expo (TS).** Un solo lenguaje con el resto del stack, buen soporte de
  geolocalización en segundo plano, build de APK sin tienda. **(ELEGIDA.)**
- **Android nativo (Kotlin).** Máximo control del GPS/servicios, pero stack aparte y más
  lento de construir/mantener para el equipo. Descartada salvo que RN tope con un límite.

### Sobre la captura de GPS en segundo plano
- **`react-native-background-geolocation` (transistorsoft).** Geofencing + tracking en
  segundo plano robustos, maneja los asesinatos de proceso de los OEM. Requiere
  **licencia Android de pago para producción**. **(ELEGIDA para producción.)**
- **`expo-location` (gratis).** Fallback para el spike/MVP y para no bloquear el arranque;
  menos robusto en segundo plano. Se usa primero para validar y como plan B.

### Sobre la distribución
- **APK privada sideload en teléfonos de la empresa. (ELEGIDA.)** Evita la revisión
  especial de "background location" de Play, la regla de 12 testers / 14 días y la cuenta
  de desarrollador. Costo: configuración por dispositivo y actualizador propio.
- Google Play (privada / Managed Google Play). Más fricción de revisión y cuenta;
  el usuario pidió explícitamente no ir por ahí. Descartada.

---

## 5. Diseño de pantallas (prototipo aprobado)

Prototipo navegable aprobado: 4 pantallas, barra de pestañas inferior, familia visual de
marca (rojo/ámbar/crema, Manrope, profundidad). Pie de página recurrente:
*"El POD y el DEX se registran en la app de FedEx. Esta pantalla es informativa."*

1. **Ruta** — header "C" con **mini-mapa arriba**, tarjeta de alerta, y **lista de
   paradas** con prioridad y estatus (entregada / alerta / prioridad / pendiente). Las
   entregadas se filtran de "siguientes paradas".
2. **Mapa** — **mapa a pantalla completa** con **tarjeta inferior colapsable** (tirador +
   chevrón) para ocultar/mostrar info y ver el mapa completo; botón flotante de recentrar.
3. **Avisos** — lista de notificaciones/avisos que manda el personal desde `app-pmy`.
4. **Detalle de parada** — mapa a pantalla completa + tarjeta colapsable con destinatario,
   **resultado del cruce** (presencia GPS vs escaneo FedEx) y contacto.

Todas las pantallas son de **solo lectura** para el chofer en esta fase.

---

## 6. Flujo

1. **Alta/vinculación (una vez por chofer):** el personal, en `app-pmy`, vincula un
   `Driver` con un `User` (credenciales de chofer). El chofer inicia sesión en la app.
2. **Alta de dispositivo (una vez por teléfono):** al primer login se registra el
   dispositivo (id, versión, token de push) y se guía la configuración de permisos
   (ubicación "siempre", batería sin optimizar, notificación del servicio).
3. **En jornada/ruta activa:** la app lee la(s) `PackageDispatch` del chofer del día y
   pinta Ruta/Mapa/Detalle. En segundo plano envía **pings de GPS** a `pmy-api` (en lotes).
4. **Backend:** `pmy-api` guarda los pings, actualiza la posición real del chofer, y el
   **motor de cruce** compara, por parada, la **permanencia en geocerca** contra el
   **estatus FedEx** (leído por tracking). Si hubo permanencia sin POD/DEX → **alerta**.
5. **Monitoreo:** el tablero "Monitoreo de Rutas" muestra posición real + alertas de cruce.
6. **Avisos:** el personal manda un aviso desde `app-pmy`; llega al chofer por push y
   aparece en "Avisos".

---

## 7. Cambios de datos / BD (en `pmy-api`)

> Los nombres son propuestas; se afinan al planear. Todo son **altas** salvo el vínculo
> `Driver`→`User`.

1. **`Driver` ↔ `User` (login de chofer).** Vincular `Driver` con un `User` (rol chofer).
   Define quién ve qué ruta y a quién se atribuye el GPS.
2. **Pings de ubicación** (tabla nueva, p. ej. `driver_location_ping`):
   `driverId`, `packageDispatchId?`, `lat`, `lng`, `accuracy`, `speed?`, `heading?`,
   `battery?`, `isMoving?`, `recordedAt` (del dispositivo), `receivedAt` (del servidor).
   Pensada para alto volumen e ingesta por lotes.
3. **Dispositivos** (tabla nueva, p. ej. `driver_device`): `deviceId`, `driverId`,
   `pushToken` (FCM), `appVersion`, `platform`, `lastSeenAt`. Para push y para saber qué
   teléfono trae qué versión.
4. **Avisos / notificaciones** (tabla nueva, p. ej. `driver_notification`): `driverId`,
   `title`, `body`, `createdAt`, `readAt?`, `senderUserId`. Historial de lo que ve en
   "Avisos".
5. **Geocercas de parada / resultado de cruce.** Las paradas provienen de los `Shipment`
   de la `PackageDispatch`. La **coordenada por parada ya existe en el backend**: se
   **reutiliza** `GeocodeService` + `MonitoringService.getRouteStopCoordinates(dispatchId)`,
   que geocodifica la dirección del destinatario (caché persistente en BD, cascada
   Nominatim/Photon, y **corrección manual como verdad de campo**) — no se inventa
   geocodificación nueva. Solo se agrega un registro del resultado del cruce
   (tabla nueva, p. ej. `stop_geofence_check`: `shipmentId`/`stopId`, `dwellSeconds`,
   `enteredAt`, `exitedAt`, `fedexScanStatus`, `flagged`, `resolvedAt?`). El radio de la
   geocerca debe tolerar el error de geocodificación (direcciones que caen al centroide
   del CP); las correcciones manuales existentes suben la precisión donde importa.
6. **Métricas de rendimiento.** En Fase 1 se **derivan** de los pings + estatus FedEx
   (no hay tabla de métricas todavía); si se requiere precomputar, se añade después.

**Endpoints nuevos (app del chofer):** login de chofer; `GET` ruta(s) del chofer
autenticado; `POST` pings de ubicación (lote); `GET`/marcar avisos; registrar
dispositivo/token; versión mínima soportada (para el actualizador). **Admin
(`app-pmy`):** mandar aviso a chofer. **Monitoreo:** consumir posición real + alertas.

---

## 8. Lo que queda a criterio del constructor (plan)

- Estructura concreta del repo `app-chofer-pmy` (navegación, estado, capa de API, theming
  compartido con la familia visual de `app-pmy`).
- Esquema exacto de tablas/migraciones y DTOs/validación en `pmy-api`.
- Estrategia de autenticación del chofer (reusar el guard/JWT existente con un rol nuevo).
- Formato y cadencia del envío de pings por lote (tamaño de lote, reintentos offline,
  ventana de "ruta activa").
- Parámetros del motor de cruce (radio de geocerca, minutos de permanencia que disparan
  alerta) — valores iniciales razonables, afinables con datos reales.
- Mecánica del actualizador in-app (dónde se hospeda la APK, cómo se checa versión).
- Guion de onboarding de permisos por fabricante (Xiaomi/Samsung/etc. matan procesos
  distinto).

---

## 9. Decisiones a confirmar contigo

- **Ventana de captura de GPS (qué es "ruta activa"/jornada).** Define cuándo prende y
  apaga el GPS — afecta batería, privacidad, volumen de datos y la ventana del cruce.
  **Default propuesto (mi decisión, corregible):** capturar mientras el chofer tenga una
  `PackageDispatch` activa del día — desde el primer login de la jornada hasta que la
  salida se marque como llegada/cerrada — más un botón "Terminé mi ruta" como seguro
  para cortar la captura. (Alternativas: solo mientras hay sesión abierta; o un toggle
  manual "iniciar/terminar jornada".)
- **Licencia de `react-native-background-geolocation`:** aprobar el costo para producción,
  o decidir vivir con `expo-location` si el segundo plano resulta "suficiente". **No
  bloquea el arranque:** el MVP/spike usa `expo-location` gratis; la licencia se decide al
  llegar a producción.

## 10. Notas / ganchos a futuro (fuera de alcance de Fase 1)

- **"Cierre de rutas":** ya existe `RouteClosure` + `RouteclosureService` en el backend;
  cuando se diseñe el cierre desde la app, se conectará ahí. Pendiente de diseño aparte:
  ¿pestaña #4 o botón de fin de ruta?
- Métricas de rendimiento precomputadas, navegación turn-by-turn, soporte iOS.
