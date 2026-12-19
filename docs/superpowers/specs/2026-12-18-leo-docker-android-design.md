# LEO en Docker Android por sucursal — diseño

Fecha: 2026-12-18 · Estado: **aprobado por el usuario** · Maqueta: `docs/superpowers/mockups/leo-dispositivos.html`

## Intención y porqué

Las sucursales usan **FedEx LEO Lite** (APK `LeoLiteApp.Android` 6.600.7.85) **solo para registrar guías al
recibir paquetes y al hacer inventario**. Hoy lo corren en **BlueStacks** en la PC de cada sucursal y falla
demasiado. Queremos que cada sucursal tenga su LEO estable corriendo en el servidor (Docker), y que se pueda
**ver gráficamente, en vivo**, lo que se hace en cada uno — no una consola.

Los choferes siguen con la app oficial en su teléfono; estas instancias no representan a ningún chofer.

## Metas

- Una instancia Android (redroid) por sucursal, persistente (no se pierde la sesión de LEO al reiniciar).
- Ubicación fija = **bodega de la sucursal** (correcto para FedEx).
- Pantalla en app-pmy (Bodega → LEO): pared de pantallas en vivo, usar/mirar, pegar guías, reiniciar.
- Un solo usuario controla a la vez; los demás miran. Bitácora de quién usó cada LEO.
- Piloto: **Hermosillo**.

## No-metas

- Escaneo con cámara o lector Honeywell (las guías se copian y pegan).
- Automatizar LEO (bots que capturen solos). El humano opera LEO.
- Alternativas a Docker Android (decisión del usuario: no se evalúan otras).

## Anti-metas

- Exponer el puerto adb a internet (compromete el servidor). adb solo en `127.0.0.1`.
- Que una sucursal pueda ver/controlar el LEO de otra.

## Restricciones

- El APK es **solo ARM** (`arm64-v8a`, `armeabi-v7a`), Xamarin/Mono, usa Play Services/Firebase.
  El servidor es x86 (Xeon) ⇒ imagen redroid con **libndk_translation** + GApps (redroid-script).
- redroid requiere Linux con `binder_linux` (linux-modules-extra); en kernels nuevos `use_memfd=1` en vez de ashmem.
- ~3 GB RAM por instancia ⇒ horario de encendido para no tener todas prendidas.
- Acceso desde fuera vía el Cloudflare Tunnel existente (como Acceso remoto / Guacamole).

## Enfoque (elegido)

redroid por sucursal + **ws-scrcpy** (video H.264 en vivo + control + portapapeles) embebido en app-pmy, con
pmy-api como puerta (permisos, candado de control, bitácora) y control de contenedores vía Docker API + adb.
Alternativas (budtmo/docker-android, BlueStacks centralizado, hardware ARM) fueron descartadas por el usuario.

## Paso 0 — Prueba de 1 día (spike, desechable)

Script `deploy/leo-piloto/setup-leo-piloto.sh` en el servidor: módulos de kernel, imagen redroid 11 + ndk +
gapps, contenedor `leo-hermosillo`, instalar APK, ubicación fija, ver con scrcpy por Acceso remoto.
**Criterio de éxito:** LEO abre, inicia sesión, se pegan guías y registra, y aguanta una jornada sin cerrarse
(o se recupera con reinicio en < 1 min). RAM real medida. Si falla la traducción ARM, se vuelve a este diseño.

## Diseño

### Infraestructura (servidor Ubuntu)

- Contenedor por sucursal `leo-<slug>`: imagen `redroid/redroid:11.0.0_gapps_ndk` (construida con redroid-script),
  `--privileged`, volumen `/srv/leo/<slug>/data:/data`, adb publicado en `127.0.0.1:<5560+n>`, límites `--memory`/`--cpus`,
  `androidboot.redroid_width=720 height=1280 dpi=320`, `use_memfd=1`, props de native bridge.
- Ubicación fija: app open-source **Appium Settings** (`io.appium.settings`) como proveedor de ubicación simulada.
- **ws-scrcpy** (un contenedor) conectado a todos los adb; solo accesible a través de pmy-api.

### Backend (pmy-api) — módulo nuevo `leo-devices`

- CRUD de instancias (superadmin) ↔ crea/actualiza/elimina contenedor.
- Estado periódico (Docker inspect + `adb shell pidof <paquete LEO>`) → `lastStatus`, `lastSeenAt`.
- Acciones: encender, apagar, reiniciar LEO (`am force-stop` + launch), reiniciar dispositivo, aplicar ubicación.
- Reapertura automática si LEO se cierra (si `autoRestart`), y encendido/apagado por horario (cron, hora Hermosillo).
- Candado de control: solo un `control` activo por dispositivo; `view` ilimitado. "Pedir control" notifica al que lo tiene.
- Pegar guías: valida lista, la pone en el portapapeles del Android (mensaje SET_CLIPBOARD de scrcpy) y registra
  el conteo en la sesión. Fuentes: manual, desembarque, inventario.
- Proxy WS autenticado hacia ws-scrcpy (mismo patrón que `src/guacamole`): token firmado por dispositivo+modo.
- Permisos: superadmin todo; usuario de sucursal solo el dispositivo de su sucursal.

### Datos (migración nueva)

`leo_device`: `id`, `subsidiaryId` (único), `containerName`, `adbPort`, `latitude`, `longitude`,
`memoryMb`, `cpus`, `scheduleStart`, `scheduleEnd`, `autoRestart`, `apkVersion`, `enabled`,
`lastStatus`, `lastSeenAt`, `createdAt`, `updatedAt`.

`leo_device_session`: `id`, `deviceId`, `userId`, `mode` (`view`|`control`), `startedAt`, `endedAt`,
`pastedCount`.

### Frontend (app-pmy) — Bodega → LEO

1. Pared de pantallas (tarjetas por sucursal; filtros en OperationHeader).
2. Usar LEO de una sucursal (pantalla grande, estado, quién mira, reiniciar, actividad del día).
3. Diálogo Pegar guías.
4. Diálogo Configurar instancia (superadmin).

## Lo que queda al builder

- Elección exacta de imagen/versión de Android según resultado del spike.
- Fuente del SET_CLIPBOARD (protocolo scrcpy directo vs comando adb).
- Frecuencia del sondeo de estado.
