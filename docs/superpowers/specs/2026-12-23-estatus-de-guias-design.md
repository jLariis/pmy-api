# Reporte "Estatus de guías"

**Fecha:** 2026-12-23 · **Aprobado por el usuario** sobre la maqueta `reporte-estatus-guias.html` (local, no se versiona: trae números de guía reales).

## Para qué
Pegar una lista de guías FedEx y DHL y saber de cada una: último estatus, sucursal, quién la movió
y cuáles hay que revisar. Sustituye el Excel que se armaba a mano.

## Qué hace
- Tarjeta nueva en **Reportes** (`reportes.estatusguias`, mismos roles que los demás reportes).
- Se pegan hasta 1,000 guías; las repetidas cuentan una vez y se avisa de números que no parecen guía.
- Resultado: totales, "Por revisar", filtros (sucursal, estatus, paquetería, chofer), vista por sucursal.
- Acciones por guía: **Ver detalle** y **Ver historial**, en un panel lateral.
- Cada movimiento interno dice quién lo hizo: salida (chofer, unidad, quién capturó), desembarque,
  inventario, devolución, traspaso, alta y cierre de ruta.
- Excel con tres hojas (Guías, Resumen, Por revisar) que respeta los filtros.

## Qué no hace
- No consulta FedEx ni DHL en vivo, no guarda las listas y no modifica nada.

## Enfoques
1. **Endpoint por lote para la tabla + expediente existente para el panel (elegido).** La tabla sale en
   una consulta y el panel reutiliza `GET /package-dossier/:query`.
2. Llamar al expediente una vez por guía: cero backend, pero 1,000 peticiones por reporte.
3. Un endpoint que regrese todo el historial de todas las guías: respuesta enorme para ver una o dos.

## Reglas
- Registro vigente: el más reciente de la guía; si DHL trae varias piezas en ese consolidado, manda la
  pieza con el movimiento más nuevo. Un registro dado de baja solo se usa si no hay otro.
- Por revisar: no encontrada · ya se había entregado (registro anterior entregado) · en ruta con último
  movimiento de otro día (Hermosillo) · piezas con distinto estatus · pendiente sin movimientos · dada de baja.
- "Ruta cerrada" en el expediente se decide por el cierre real (`route_closure`), no por
  `package_dispatch.closedAt`, que la BD llena al crear la salida.

## Cambios
- **pmy-api:** `POST /package-dossier/status-report`, responsables y eventos nuevos en el expediente,
  permiso y migración 136 (solo inserta el permiso; no cambia tablas).
- **app-pmy:** `components/reportes/guide-status/`, lógica pura en `lib/guide-status.ts`, Excel en
  `lib/services/reportes/guide-status-excel.ts`.
