# App Chofer — Cimientos de Backend (Plan 1) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dar a `pmy-api` las piezas de servidor que la app del chofer necesita: login de chofer, registro de dispositivo, ingesta de GPS, "mi ruta de hoy" y avisos.

**Architecture:** Un módulo nuevo `driver-app` en `pmy-api` que reutiliza el auth existente (JWT + `HasRole`). Los choferes son usuarios (`User`) con rol `chofer`, ligados 1-a-1 a un `Driver`. Endpoints del chofer bajo `/driver/me/*` (resueltos desde el JWT); endpoints de staff para ligar login y crear avisos. Tres tablas nuevas (pings de GPS, dispositivos, avisos) más una columna `userId` en `driver`. No se crea backend nuevo ni se duplica la lógica de rutas: "mi ruta" reutiliza `PackageDispatchService`.

**Tech Stack:** NestJS, TypeORM, MySQL, class-validator, passport-jwt, bcrypt, jest.

**Spec:** `docs/superpowers/specs/2026-12-06-app-chofer-design.md`

## Global Constraints

- TypeScript sobre NestJS + TypeORM + MySQL; todo entra por `pmy-api` (no backend nuevo).
- **Autenticación: se reutiliza la existente, sin cambiarla.** Login por `POST /auth/token`
  (email+password, `LocalAuthGuard`). JWT payload `{ sub, email, role }`. Endpoints
  protegidos con `@UseGuards(JwtAuthGuard)` + `@HasRole([...])`.
- **El enum de rol que leen el guard y el decorador es `src/auth/enums/role.enum.ts`**
  (NO `src/common/enums/role.enum.ts`). El rol nuevo se agrega ahí y también a la unión
  de `User.role` en `src/entities/user.entity.ts`.
- `req.user` (de `JwtStrategy.validate`) expone `{ userId, email, role, name, lastName,
  subsidiary, subsidiaryIds, permissions, ... }`. El chofer se resuelve por `req.user.userId`.
- **Día operativo = America/Hermosillo (UTC-7).** Para "hoy" en salidas a ruta reutilizar
  el patrón existente: `COALESCE(pd.routeDate, DATE(pd.createdAt - INTERVAL 7 HOUR))`.
- **Migraciones idempotentes**, con chequeo en `information_schema` antes de `ALTER`/crear,
  y con `down()` que revierte. Nombre de clase `Nombre<timestamp>` con sufijo numérico.
  El último número usado es `...123`; **verificar el siguiente libre** (otras ramas pueden
  haber tomado números) y continuar desde ahí.
- Validación de entrada con class-validator (hay `ValidationPipe` global en `main.ts`).
- Nunca confiar en el reloj del dispositivo para lógica de negocio: el `recordedAt` del
  ping se guarda como dato, pero el servidor registra su propio `receivedAt`.
- No hacer push/PR; solo commits locales (regla del proyecto).

## Review Focus

- **Chofer sin salida a ruta hoy** → `GET /driver/me/route` responde ruta vacía, no error. (Task 3)
- **Ping con lat/lng fuera de rango o NaN** → se rechaza con 400; no se guarda basura. (Task 4)
- **Lote de GPS grande (vaciado de backlog offline)** → se acepta hasta un tope y responde cuántos guardó. (Task 4)
- **Acceso cruzado de roles**: un `admin`/`user` que pega a `/driver/me/*` → 403; un `chofer` que pega a los endpoints de staff → 403. (Task 2)
- **Reasignación de teléfono** (mismo `deviceId`, distinto chofer) → el registro queda apuntando al chofer actual, sin dejar el `pushToken` ligado al anterior. (Task 5)

---

### Task 1: Identidad del chofer — rol `chofer`, liga `Driver`↔`User`, servicio de vinculación

**Files:**
- Modify: `src/auth/enums/role.enum.ts` (agregar `Chofer = 'chofer'`)
- Modify: `src/entities/user.entity.ts:38-39` (agregar `'chofer'` a la unión de `role`)
- Modify: `src/entities/driver.entity.ts` (agregar relación `user`/`userId`)
- Create: `src/database/migrations/<next>-DriverUserLink.ts`
- Create: `src/driver-app/driver-app.service.ts`
- Create: `src/driver-app/driver-app.module.ts` (registra la entidad `Driver`, `User`; providers/controllers se agregan en tasks siguientes)
- Test: `src/driver-app/driver-app.service.spec.ts`

**Interfaces:**
- Produces:
  - `Role.Chofer = 'chofer'`
  - `Driver.user?: User`, `Driver.userId?: string` (FK `userId`, nullable)
  - `DriverAppService.linkDriverToLogin(driverId: string, dto: { email: string; password: string }): Promise<{ driverId: string; userId: string }>` — crea un `User` con `role='chofer'` (password hasheado con bcrypt, 10 rounds, igual que `AuthService`), copia `subsidiary` del driver, y setea `driver.userId`. Falla si el driver ya está ligado o el email ya existe.
  - `DriverAppService.getDriverByUserId(userId: string): Promise<Driver>` — resuelve el driver ligado; lanza 404 (`BusinessException`) si no hay.

- [ ] **Step 1: Escribir el test que falla** (estilo `src/auth/auth.service.spec.ts`: `Test.createTestingModule` con repos mockeados vía `getRepositoryToken`)

```ts
describe('DriverAppService.linkDriverToLogin', () => {
  it('crea un User role=chofer con password hasheado y liga el driver', async () => {
    // driver existe y sin userId; userRepo.findByEmail -> null
    const res = await service.linkDriverToLogin('drv-1', { email: 'chofer1@pmy.local', password: 'Secreta#1' });
    expect(savedUser.role).toBe('chofer');
    expect(savedUser.password).not.toBe('Secreta#1');        // bcrypt
    expect(savedDriver.userId).toBe(res.userId);
  });
  it('falla si el driver ya tiene login', async () => {
    await expect(service.linkDriverToLogin('drv-linked', dto)).rejects.toThrow();
  });
});
describe('getDriverByUserId', () => {
  it('lanza 404 si ningún driver está ligado a ese userId', async () => {
    await expect(service.getDriverByUserId('u-x')).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Correr el test y verificar que falla**

Run: `npm test -- src/driver-app/driver-app.service.spec.ts`
Expected: FAIL (módulo/servicio inexistente)

- [ ] **Step 3: Implementar el rol, la liga en entidades, la migración y `DriverAppService`**

- `Role.Chofer='chofer'` y `'chofer'` en la unión de `User.role`.
- En `Driver`: `@ManyToOne(() => User, { nullable: true }) @JoinColumn({ name: 'userId' }) user?: User;` + `@Column({ nullable: true }) userId?: string;`.
- Migración `DriverUserLink`: `up` agrega columna `userId` varchar(36) NULL a `driver` (patrón `addIfMissing` por `information_schema`); `down` la quita.
- `DriverAppService`: `linkDriverToLogin` y `getDriverByUserId` según las firmas de arriba; bcrypt y `BusinessException` como en `AuthService`.
- `DriverAppModule`: `TypeOrmModule.forFeature([Driver, User])`, provider `DriverAppService`; impórtalo en `app.module.ts`.

- [ ] **Step 4: Correr el test y verificar que pasa**

Run: `npm test -- src/driver-app/driver-app.service.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/auth/enums/role.enum.ts src/entities/user.entity.ts src/entities/driver.entity.ts src/database/migrations src/driver-app
git commit -m "feat(driver-app): rol chofer + liga Driver-User y servicio de vinculación"
```

---

### Task 2: Guard de chofer + endpoints `GET /driver/me` y staff `POST /drivers/:driverId/login`

**Files:**
- Create: `src/driver-app/driver-app.controller.ts` (chofer; base `@Controller('driver')`)
- Create: `src/driver-app/driver-admin.controller.ts` (staff; base `@Controller('drivers')`)
- Create: `src/driver-app/dto/link-driver-login.dto.ts`
- Modify: `src/driver-app/driver-app.module.ts` (registrar ambos controllers)
- Test: `src/driver-app/driver-app.controller.spec.ts`

**Interfaces:**
- Consumes: `DriverAppService.linkDriverToLogin`, `getDriverByUserId` (Task 1).
- Produces:
  - `GET /driver/me` → perfil público del driver `{ id, name, phoneNumber, subsidiary, status }`. Guard: `JwtAuthGuard` + `@HasRole([Role.Chofer])`. Resuelve con `getDriverByUserId(req.user.userId)`.
  - `POST /drivers/:driverId/login` (body `LinkDriverLoginDto`) → `{ driverId, userId }`. Guard: `JwtAuthGuard` + `@HasRole([Role.Admin, Role.Owner, Role.SuperAdmin])`.
  - `LinkDriverLoginDto { email: string (@IsEmail); password: string (@MinLength(8)) }`.

- [ ] **Step 1: Escribir el test que falla**

```ts
it('GET /driver/me devuelve el driver ligado al usuario del token', async () => {
  // req.user = { userId:'u1', role:'chofer' }; service.getDriverByUserId -> driver
  expect(body.id).toBe('drv-1');
});
it('un rol no-chofer recibe 403 en /driver/me', async () => { /* HasRole excluye */ });
it('POST /drivers/:id/login liga y devuelve userId', async () => {
  expect(body.userId).toBeDefined();
});
```

- [ ] **Step 2: Correr y verificar que falla**

Run: `npm test -- src/driver-app/driver-app.controller.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implementar los controllers y el DTO**

Chofer controller con `@HasRole([Role.Chofer])`; admin controller con `@HasRole([Role.Admin, Role.Owner, Role.SuperAdmin])`. La resolución 403 la hace el `RolesGuard` existente. Registrar ambos en el módulo. (Si `@Controller('drivers')` colisiona con un controlador existente, usar base `driver-admin` y anotarlo.)

- [ ] **Step 4: Correr y verificar que pasa**

Run: `npm test -- src/driver-app/driver-app.controller.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/driver-app
git commit -m "feat(driver-app): guard de chofer, GET /driver/me y liga de login (staff)"
```

---

### Task 3: `GET /driver/me/route` — salida(s) a ruta de hoy con sus paradas

**Files:**
- Modify: `src/driver-app/driver-app.service.ts` (método `getTodayRouteForDriver`)
- Modify: `src/driver-app/driver-app.controller.ts` (endpoint)
- Modify: `src/driver-app/driver-app.module.ts` (importar `PackageDispatchModule` para reusar `PackageDispatchService`)
- Test: `src/driver-app/driver-app.service.spec.ts` (ampliar)

**Interfaces:**
- Consumes: `getDriverByUserId` (Task 1); `PackageDispatchService.findOneWithShipmentsForMonitoring(dispatchId)` y el patrón de día operativo (`COALESCE(pd.routeDate, DATE(pd.createdAt - INTERVAL 7 HOUR))`) sobre `package_dispatch_drivers`.
- Produces:
  - `DriverAppService.getTodayRouteForDriver(driverId: string, date?: string): Promise<{ date: string; dispatches: Array<{ id: string; routeDate: string; status: string; vehicle?: any; stops: Array<{ shipmentId: string; trackingNumber: string; recipientName: string; recipientAddress: string; recipientCity: string; recipientZip: string; status: string; priority?: boolean }> }> }>`.
  - `GET /driver/me/route?date=YYYY-MM-DD` (default: hoy Hermosillo). Guard chofer.

- [ ] **Step 1: Escribir el test que falla**

```ts
it('devuelve la(s) salida(s) de hoy del chofer con sus paradas', async () => {
  // query de dispatchIds de hoy para driverId -> ['d1']; findOneWithShipmentsForMonitoring('d1') -> dispatch con shipments
  const r = await service.getTodayRouteForDriver('drv-1');
  expect(r.dispatches[0].stops.length).toBeGreaterThan(0);
});
it('sin salida hoy, devuelve dispatches: [] (no lanza)', async () => {
  const r = await service.getTodayRouteForDriver('drv-sin');
  expect(r.dispatches).toEqual([]);
});
```

- [ ] **Step 2: Correr y verificar que falla**

Run: `npm test -- src/driver-app/driver-app.service.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implementar `getTodayRouteForDriver` + endpoint**

Query de `dispatchId`s del día para el driver (join `package_dispatch_drivers`, filtro por día operativo); por cada uno, `findOneWithShipmentsForMonitoring` y mapear a paradas. Mapear `priority` desde el campo/flag que ya traiga el shipment si existe; si no, omitir.

- [ ] **Step 4: Correr y verificar que pasa** — `npm test -- src/driver-app/driver-app.service.spec.ts` → PASS

- [ ] **Step 5: Commit**

```bash
git add src/driver-app
git commit -m "feat(driver-app): GET /driver/me/route con las salidas a ruta del día"
```

---

### Task 4: Ingesta de GPS — entidad, tabla y `POST /driver/me/location` (lote)

**Files:**
- Create: `src/entities/driver-location-ping.entity.ts`
- Create: `src/database/migrations/<next>-DriverLocationPing.ts`
- Create: `src/driver-app/dto/location-batch.dto.ts`
- Modify: `src/driver-app/driver-app.service.ts` (`ingestLocationBatch`)
- Modify: `src/driver-app/driver-app.controller.ts` (endpoint) y `driver-app.module.ts` (forFeature + `DriverLocationPing`)
- Test: `src/driver-app/driver-app.service.spec.ts` (ampliar)

**Interfaces:**
- Consumes: `getDriverByUserId` (Task 1).
- Produces:
  - Entidad `DriverLocationPing` (tabla `driver_location_ping`): `id` uuid; `driverId`; `dispatchId?`; `lat` decimal(10,7); `lng` decimal(10,7); `accuracy?` float; `speed?` float; `heading?` float; `battery?` int; `isMoving?` boolean; `recordedAt` datetime (reloj del equipo); `receivedAt` datetime default `CURRENT_TIMESTAMP`. Índice `(driverId, recordedAt)`.
  - `LocationPingDto { lat (@IsLatitude), lng (@IsLongitude), accuracy?, speed?, heading?, battery?, isMoving?, recordedAt (@IsISO8601) }`; `LocationBatchDto { pings: LocationPingDto[] (@ValidateNested({each:true}) @ArrayMaxSize(500)) }`.
  - `DriverAppService.ingestLocationBatch(driverId: string, dto: LocationBatchDto): Promise<{ accepted: number }>` — persiste cada ping con `driverId` y `receivedAt=now`.
  - `POST /driver/me/location` (body `LocationBatchDto`) → `{ accepted }`. Guard chofer.

- [ ] **Step 1: Escribir el test que falla**

```ts
it('persiste el lote atribuido al driver y responde accepted=N', async () => {
  const r = await service.ingestLocationBatch('drv-1', { pings: [p1, p2] });
  expect(r.accepted).toBe(2);
  expect(savedRows.every(x => x.driverId === 'drv-1')).toBe(true);
});
// Validación (test de DTO / e2e con ValidationPipe):
it('rechaza lat/lng fuera de rango con 400', () => { /* lat=200 -> @IsLatitude falla */ });
it('rechaza un lote de más de 500 pings', () => { /* @ArrayMaxSize */ });
```

- [ ] **Step 2: Correr y verificar que falla** — `npm test -- src/driver-app/driver-app.service.spec.ts` → FAIL

- [ ] **Step 3: Implementar entidad, migración, DTOs, servicio y endpoint**

Migración crea la tabla con `CREATE TABLE IF NOT EXISTS` (o chequeo `information_schema`) y el índice; `down` hace `DROP TABLE`. El servicio ignora `recordedAt` para cualquier decisión de negocio (solo lo guarda) y fija `receivedAt` en el servidor.

- [ ] **Step 4: Correr y verificar que pasa** — PASS

- [ ] **Step 5: Commit**

```bash
git add src/entities/driver-location-ping.entity.ts src/database/migrations src/driver-app
git commit -m "feat(driver-app): ingesta de GPS por lote (POST /driver/me/location)"
```

---

### Task 5: Registro de dispositivo — entidad, tabla y `POST /driver/me/device`

**Files:**
- Create: `src/entities/driver-device.entity.ts`
- Create: `src/database/migrations/<next>-DriverDevice.ts`
- Create: `src/driver-app/dto/register-device.dto.ts`
- Modify: `src/driver-app/driver-app.service.ts` (`registerDevice`), `driver-app.controller.ts`, `driver-app.module.ts`
- Test: `src/driver-app/driver-app.service.spec.ts` (ampliar)

**Interfaces:**
- Consumes: `getDriverByUserId` (Task 1).
- Produces:
  - Entidad `DriverDevice` (tabla `driver_device`): `id` uuid; `deviceId` varchar **unique**; `driverId`; `pushToken?`; `platform` (default `'android'`); `appVersion?`; `lastSeenAt` datetime. 
  - `RegisterDeviceDto { deviceId (@IsString @IsNotEmpty); pushToken? (@IsString); platform? (@IsIn(['android'])); appVersion? (@IsString) }`.
  - `DriverAppService.registerDevice(driverId: string, dto: RegisterDeviceDto): Promise<DriverDevice>` — **upsert por `deviceId`**: si existe, actualiza `driverId` (reasignación de teléfono), `pushToken`, `appVersion`, `lastSeenAt`.
  - `POST /driver/me/device` → el dispositivo. Guard chofer.

- [ ] **Step 1: Escribir el test que falla**

```ts
it('registra un dispositivo nuevo ligado al chofer', async () => {
  const d = await service.registerDevice('drv-1', { deviceId:'dev-A', pushToken:'t1', appVersion:'1.0.0' });
  expect(d.driverId).toBe('drv-1');
});
it('re-registrar el mismo deviceId con otro chofer reasigna dueño y token', async () => {
  const d = await service.registerDevice('drv-2', { deviceId:'dev-A', pushToken:'t2' });
  expect(d.driverId).toBe('drv-2');
  expect(d.pushToken).toBe('t2');
});
```

- [ ] **Step 2: Correr y verificar que falla** — FAIL

- [ ] **Step 3: Implementar entidad (unique en `deviceId`), migración, DTO, upsert y endpoint**

- [ ] **Step 4: Correr y verificar que pasa** — PASS

- [ ] **Step 5: Commit**

```bash
git add src/entities/driver-device.entity.ts src/database/migrations src/driver-app
git commit -m "feat(driver-app): registro/upsert de dispositivo (POST /driver/me/device)"
```

---

### Task 6: Avisos — entidad, tabla, listar/marcar (chofer) y crear (staff)

**Files:**
- Create: `src/entities/driver-notification.entity.ts`
- Create: `src/database/migrations/<next>-DriverNotification.ts`
- Create: `src/driver-app/dto/create-driver-notification.dto.ts`
- Modify: `src/driver-app/driver-app.service.ts` (`listNotifications`, `markNotificationRead`, `createNotification`), `driver-app.controller.ts`, `driver-admin.controller.ts`, `driver-app.module.ts`
- Test: `src/driver-app/driver-app.service.spec.ts` (ampliar)

**Interfaces:**
- Consumes: `getDriverByUserId` (Task 1).
- Produces:
  - Entidad `DriverNotification` (tabla `driver_notification`): `id` uuid; `driverId`; `title`; `body` text; `createdAt` datetime default now; `readAt?` datetime; `senderUserId?`.
  - `CreateDriverNotificationDto { title (@IsString @IsNotEmpty); body (@IsString @IsNotEmpty) }`.
  - `DriverAppService.createNotification(driverId, dto, senderUserId): Promise<DriverNotification>`
  - `DriverAppService.listNotifications(driverId): Promise<DriverNotification[]>` (más recientes primero)
  - `DriverAppService.markNotificationRead(driverId, notificationId): Promise<DriverNotification>` (valida que el aviso sea del chofer; setea `readAt=now`)
  - Chofer: `GET /driver/me/notifications`, `POST /driver/me/notifications/:id/read`.
  - Staff: `POST /drivers/:driverId/notifications` (body `CreateDriverNotificationDto`, `senderUserId=req.user.userId`), `@HasRole([Role.Admin, Role.Owner, Role.SuperAdmin])`.

- [ ] **Step 1: Escribir el test que falla**

```ts
it('crear un aviso lo hace aparecer en la lista del chofer', async () => {
  await service.createNotification('drv-1', { title:'t', body:'b' }, 'staff-1');
  const list = await service.listNotifications('drv-1');
  expect(list[0].title).toBe('t');
});
it('marcar leído setea readAt y solo sobre avisos propios', async () => {
  const n = await service.markNotificationRead('drv-1', 'ntf-1');
  expect(n.readAt).toBeInstanceOf(Date);
  await expect(service.markNotificationRead('drv-1', 'ntf-de-otro')).rejects.toThrow();
});
```

- [ ] **Step 2: Correr y verificar que falla** — FAIL

- [ ] **Step 3: Implementar entidad, migración, DTO, servicio y endpoints (chofer + staff)**

- [ ] **Step 4: Correr y verificar que pasa** — PASS

- [ ] **Step 5: Correr toda la suite del módulo + migraciones en limpio, luego commit**

Run: `npm test -- src/driver-app` y `npm run migration:run` (contra BD de desarrollo) para confirmar que las 4 migraciones aplican y revierten.
```bash
git add src/entities/driver-notification.entity.ts src/database/migrations src/driver-app
git commit -m "feat(driver-app): avisos del chofer (listar/marcar) y creación desde staff"
```
