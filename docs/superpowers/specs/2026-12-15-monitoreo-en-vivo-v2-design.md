# Monitoreo en vivo v2 — diseño técnico

**Fecha:** 2026-12-15 · **Rama:** `feat/monitoreo-rutas-v2` (pmy-api y app-pmy)
**Mockup aprobado:** `docs/superpowers/mockups/monitoreo-v2-torre.html` (Torre de control + Carriles)

## 1. Alcance

Pantalla **nueva** "Monitoreo en vivo v2". Se agrega junto a lo existente; **no se borra ni se modifica**:

- `app/monitoreo-rutas` (Monitoreo de Rutas experimental) y sus endpoints `monitoring/routes/*`.
- `app/operaciones/monitoreo` (monitoreo por consolidado / desembarque / ruta).

Solo se **reutilizan** (sin cambiar su comportamiento) los servicios del backend que ya calculan el estatus en vivo.

## 2. Pantalla (como el mockup)

- **Encabezado (`OperationHeader`)**: buscador de guía o destinatario (`/`), sucursal, fecha e indicador EN VIVO con "actualizado hace N s".
- **Mapa (arriba)**: todas las rutas de la sucursal en el día.
  - Paradas coloreadas por estado (entregada, DEX, parcial, pendiente).
  - Recorrido **por calles** (OSRM): sólido lo recorrido, punteado el tramo actual.
  - Camión en la posición estimada sobre la calle.
  - Panel izquierdo: totales y una tarjeta por ruta con su fase y el cierre estimado.
  - Panel derecho: actividad en vivo.
- **Dock inferior** (redimensionable y minimizable):
  - **Carriles**: un carril por chofer de 08:00 a 20:00, con un punto por entrega o DEX, huecos de más de 30 min, tramo "sin cierre", proyección al cierre y la línea de "ahora".
  - **Paradas y guías**: tabla de remesas expandibles a guías, con filtros Todas, Pendientes, Entregadas, DEX y Vencen hoy, y exportar a Excel.
- **Interacción**:
  - Clic en una ruta: enfoca el mapa en ella.
  - Clic en una parada o en un punto del carril: vuela a la parada, abre su popup y resalta su fila.
  - Al buscar una guía, se selecciona su ruta y su parada.
- **Avisos (toast)**: DEX nuevo, chofer 40 min sin actividad y "chofer en bodega, falta el cierre".

## 3. Regla de negocio: fases de una ruta

**La ruta termina con su cierre** (`RouteClosure.closeDate`), no con la última entrega.

| Fase | Condición |
|---|---|
| Sin salir | ahora < `startTime`/`createdAt` |
| En ruta | hay paradas pendientes y el chofer sigue visitando |
| Regresando | ya no visita paradas, va de regreso a bodega |
| En bodega · sin cierre | llegó a bodega (estimado) y no existe `RouteClosure` → **alerta** |
| Cerrada | existe `RouteClosure.closeDate` |

- **Cierre estimado** = ahora + (paradas restantes ÷ ritmo) + duración del regreso a bodega (OSRM) + 15 min de margen.
- Las paradas que siguen pendientes al regresar **no** impiden la fase "en bodega": son devoluciones que se resuelven en el cierre.

## 4. Backend (pmy-api)

### 4.1 Endpoint nuevo: `GET monitoring/live-v2/board?subsidiaryId=&date=YYYY-MM-DD`

Una sola respuesta con todo lo que necesita la pantalla. El frontend la consulta cada 20 s.

Para cada ruta del día (`findBySubsidiaryAndDate`, `pLimit(3)`) se reutiliza `getLiveRouteStatus` **tal cual**. Así se comparte su caché de 75 s con el Monitoreo de Rutas y no se le pega más a FedEx.

Sobre ese resultado se agrega:

- **`arrivalAt` por parada**: primer evento final del día (entregado o DEX) en `shipment_status`. Ordena el recorrido y pinta los puntos del carril.
- **`closeDate`** de `RouteClosure` (ya viene como `routeClosedAt`).
- **Fase y cierre estimado**: se calculan en el backend para que tarjeta, carril y alertas digan lo mismo.

```ts
{
  subsidiary: { id, name, lat, lng },          // lat/lng de Subsidiary = bodega en el mapa
  generatedAt, fromCache,
  routes: [{
    id, trackingNumber, routeNames, driverNames, driverPhone, vehiclePlate,
    startTime, createdAt, routeClosedAt,
    phase: 'notstarted'|'route'|'returning'|'atbase'|'closed',
    lastActivityAt, idleMinutes, paceCompletedPerHour, closeEta,
    totals: { packages, delivered, dex, pending, dueToday, paymentsPendingTotal },
    stops: [{ stopKey, recipientName, recipientAddress, recipientZip, sequence, arrivalAt,
              state: 'done'|'dex'|'partial'|'pending', lat, lng, approx,
              packages: [{ trackingNumber, status, statusAt, commitDateTime, isCharge, payment }] }],
  }],
}
```

### 4.2 Endpoint nuevo: `GET monitoring/live-v2/events?subsidiaryId=&date=&since=ISO`

Feed de actividad: eventos de `shipment_status` de las guías (normales **y** F2/cargas, por `shipmentId` y por `chargeShipmentId`) de las rutas del día, desde `since`.

- Excluye los eventos de "en ruta" y del scan 44/67 (son ruido).
- Responde de forma incremental: el frontend manda el último `since` y recibe solo lo nuevo.
- El backend calcula, a partir de estos eventos, los toasts de DEX nuevo.

### 4.3 Coordenadas

Se reutiliza `getRouteStopCoordinates` (caché de 10 min) y se le agregan dos cosas:

- **`approx`**: es `true` cuando `geocode_cache.source` no es `address` o `manual`, es decir, cuando cayó en el centroide de un CP o ciudad.
- **Descarte de coordenadas fuera de zona**: se descarta la coordenada que esté a más de 25 km de la mediana de las paradas de **su misma ruta**.
  - Se basa en los datos de la ruta, no en un radio fijo.
  - Corrige casos reales: Villa Juárez geocodificada en Cancún, Pueblo Yaqui en la sierra.
  - La parada se muestra como "sin ubicación" en la tabla y no ensucia el mapa.

### 4.4 Permiso

- Permiso nuevo **`monitoreoEnVivo`** en `permission-catalog.ts`: "Monitoreo en vivo v2", grupo Sistema, rol superadmin.
- Migración idempotente `SyncMonitoreoEnVivoPermission`, con el mismo patrón que `1786000000026`.
- **Por ahora, SOLO superadmin** (decisión del usuario, 2026-12-15). Mismo esquema que Monitoreo de Rutas:
  - Los endpoints `live-v2/*` llevan `@UseGuards(SuperAdminGuard)`. Aunque alguien asigne el permiso a otro rol desde Configuración, el backend rechaza a quien no sea superadmin.
  - El permiso `monitoreoEnVivo` (solo rol superadmin) controla el menú y `withAuth` en el frontend.
  - Abrirlo a otros roles más adelante = cambiar el guard a `@RequirePermission('monitoreoEnVivo')`. Es una línea y se haría solo cuando se decida.

### 4.5 Base de datos

- **No hay tablas nuevas ni columnas nuevas.**
- Solo se agrega la migración del permiso.
- Se verifica que exista un índice `shipment_status(shipmentId, timestamp)` y `(chargeShipmentId, timestamp)`; si falta, se agrega en la misma migración.

## 5. Frontend (app-pmy)

- **Ruta**: `app/operaciones/monitoreo-en-vivo/page.tsx`, con `withAuth(..., "monitoreoEnVivo")`.
- **Menú**: "Monitoreo en vivo v2" en el nav secundario, junto a "Monitoreo de Rutas", visible con `hasPermission(user, "monitoreoEnVivo")`.
- **Servicio**: `lib/services/monitoring/live-v2.ts`, con tipos, `fetchLiveBoard` y `fetchLiveEvents`, usando SWR con `refreshInterval` de 20 s.
- **Componentes nuevos** en `components/monitoreo-v2/`. No se importan ni se modifican los de `components/monitoreo/`; solo se reutiliza `lib/routing/osrm.ts`.

| Componente | Qué hace |
|---|---|
| `live-tower-page.tsx` | Arma la pantalla, guarda el estado de selección y monta el `OperationHeader` con los filtros |
| `live-map.tsx` | Leaflet: paradas, bodega, camiones, recorrido sólido/punteado |
| `use-road-legs.ts` | Pide a OSRM el recorrido por calles **una vez por secuencia de paradas** (se guarda en caché con la secuencia; solo se vuelve a pedir al visitar una parada nueva). Si OSRM falla, usa línea recta |
| `driver-position.ts` | Calcula la posición estimada sobre el tramo (espera en la parada y luego avanza) a partir de `arrivalAt` y la duración OSRM |
| `routes-panel.tsx` / `route-card.tsx` | Totales y tarjetas por ruta con su fase |
| `activity-feed.tsx` | Feed incremental y toasts |
| `lanes-dock.tsx` | Carriles con línea de ahora, huecos, sin cierre y proyección |
| `stops-table.tsx` | Remesas → guías, filtros, exportar |
| `live-search.tsx` | Búsqueda por guía o destinatario |

- La hora siempre se maneja en America/Hermosillo (UTC-7 fijo), igual que el monitoreo actual.

## 6. Posición del chofer (GPS)

Hoy la posición es **estimada**: sale de las horas reales de escaneo y del recorrido OSRM, y la UI lo dice así ("posición estimada · último escaneo hh:mm").

El GPS real (`POST /driver/me/location`) vive en la rama sin mergear de la app del chofer. El componente `driver-position.ts` recibe una fuente opcional `gps`, para que, cuando esa rama entre, se use la última ubicación real (si tiene menos de 2 min) en lugar de la estimada. **Fuera de alcance de esta entrega.**

## 7. Pruebas

- **Backend**:
  - Unit tests de: cálculo de fase y cierre estimado, `arrivalAt`, descarte de coordenadas fuera de zona y feed incremental (normales + F2).
  - `npm run build`.
- **Frontend**:
  - `tsc --noEmit`.
  - Unit tests de `driver-position` y del cálculo de carriles.
  - Verificación visual con una sucursal real de la BD local.
- **Regresión**: los endpoints y pantallas de Monitoreo de Rutas y del monitoreo actual responden igual que antes.

## 8. Fuera de alcance

- GPS real.
- Notificaciones push.
- Corrección masiva de la caché de geocodificación (solo se marcan o descartan las coordenadas malas).
- OSRM propio en lugar del servidor público de demostración.

## Notas de implementación (2026-12-15)

- **Geocodificación incremental**: el tablero pide solo las paradas que faltan, en segundo plano; las que no se ubican se reintentan cada 2 min. `GeocodeService.geocode` ganó la opción `acceptCachedCentroid` (por defecto `false`, sin cambio para las demás pantallas): v2 la usa para servir al instante el centroide de CP ya cacheado en lugar de re-correr la cascada (≈6 consultas/parada a 1/s).
- **Calidad de datos**: con las rutas reales del 13/12 en Bodega Obregon, varias direcciones rurales ("SN", "frente a telesecundaria") no se ubican o caen fuera de zona; la tabla las marca "sin ubicación"/"aprox." y siguen visibles en carriles y feed.
- **Bodega Obregon no tiene lat/lng** en Sucursales: sin eso no se dibuja la bodega ni el tramo de regreso y el regreso estimado usa 30 min por defecto.
- **Acceso**: endpoints con `SuperAdminGuard` (admin → 403, sin token → 401); página con `withAuth(…, ["superamin"])` (el HOC deja pasar a superadmin/superamin y a nadie más con esa lista); menú con `isSuperRole`.

- **Migraciones**: `1786000000130-SyncMonitoreoEnVivoPermission` (permiso del menú) y `1786000000131-MonitoringContactLog`. Se numeraron desde 130 porque otras ramas ya usan 125–129.

## Revisión 2 (aprobada "Sí, con registro", 2026-12-15) — mockup `monitoreo-v2-torre-r2.html`

- **Código del vehículo** (`vehicle.code`, p. ej. PMY-01; si falta, placas) en una etiqueta sobre cada camión del mapa, en la tarjeta de la ruta y en los carriles, con el color de la ruta. Al seleccionar una ruta, las etiquetas de las demás se atenúan.
- **Íconos en la tarjeta**: ⓘ abre el panel de la ruta (ruta(s) y código, salida, chofer, teléfono, licencia con vigencia, quién creó la salida, paradas visitadas, guías por estado, ritmo, último escaneo, fase, cierre, contactos del día; botón "Ir al cierre" cuando la ruta terminó paradas sin cierre). El camión abre el panel del vehículo (placas, estatus, capacidad, odómetro, próximo mantenimiento y póliza con vigencia, mantenimiento por km, enlaces a Vehículos y Mantenimiento).
- **Contactar al chofer o al cliente**: llamar (`tel:`) o abrir WhatsApp (`wa.me`, del equipo de quien monitorea) con plantilla sugerida por el estado — chofer: Avance / Sin actividad (≥30 min) / Cierre (en bodega o regresando); cliente: En camino / No localizado / Reprogramar (si la parada está en DEX). Desde la tarjeta, el panel de la ruta, la tabla de paradas (columna Contactar) y el popup de la parada en el mapa. No usa el gateway Baileys de la empresa (su vinculación sigue pendiente).
- **Registro**: tabla `monitoring_contact_log` (dispatchId, subsidiaryId, targetType driver|customer, targetName, phone, channel call|whatsapp, template, message, trackingNumber, stopKey, createdById/Name, createdAt). `POST monitoring/live-v2/contacts` (SuperAdminGuard) registra; `GET events` devuelve también `contacts` y el feed de actividad los intercala con entregas/DEX.
- **Datos nuevos del tablero**: `route.vehicle`, `route.routeCodes`, `route.drivers[]` (nombre, teléfono, vencimiento de licencia), `route.createdByName`, y `recipientPhone` por guía y por parada.

## TO DO (pospuesto por el usuario, 2026-12-15): ubicación de paradas más rápida

Diagnóstico: cascada de hasta 8 consultas externas por parada en fila a 1/s; el centroide del CP se re-pide en cada parada (CP 85200 = 66 veces en caché); muchos CP rurales no existen en OSM; las fallas no se guardan y se reintentan cada 2 min; solo se geocodifica al abrir el monitor.

Diseño propuesto (pendiente de aprobación):
1. Ubicación inmediata por CP (centroide propio = promedio de nuestras entregas en el CP; si no, Nominatim una vez por CP) marcada "aprox.".
2. Afinado en segundo plano: no re-pedir el CP por parada, caché negativo 24 h, throttle propio para Photon (2–3 en paralelo), Nominatim a 1/s.
3. Geocodificar al crear la salida a ruta (cola en segundo plano).
UI: paradas aprox. con borde punteado; "Ubicando 23/54". Datos: tablas nuevas `geocode_zip` y `geocode_miss` (1 migración). Opcional de pago: Google Geocoding solo para las que fallen.
