import { toHermosilloDateString } from './utils';
import { DEX_STATUSES } from './utils/latest-dex-codes.util';

/**
 * Excepción al Time Shield: un DEX de FedEx ocurrido el MISMO DÍA OPERATIVO de la salida a ruta
 * que tiene la guía en ruta se aplica aunque sea anterior a nuestra captura.
 *
 * Problema (Hermosillo, ruta 954482998690): la sucursal carga las F2 y captura la salida a ruta
 * al terminar el día (21:30), cuando el chofer ya repartió. El DEX de FedEx (17:42) queda "más
 * viejo" que el EN_RUTA de la captura, el Time Shield lo descarta y la guía se queda EN_RUTA:
 * Monitoreo nunca muestra el DEX.
 *
 * Solo sucursales de captura tardía (subsidiary.allowSameDayPreRegistrationFedexEvents: Hermosillo,
 * Bodega Hermosillo). En las demás, un DEX anterior a la salida puede ser del intento de FedEx de
 * esa mañana, no de nuestro chofer (test C.3 de fedex-prereg-and-commit.spec).
 *
 * Solo DEX (no cualquier evento): un escaneo de bodega de FedEx de la mañana no debe regresar a
 * bodega una guía en ruta. Solo guías EN_RUTA y solo DEX del día de su salida (Hermosillo).
 */
export function isRouteDayDex(opts: {
  lateCaptureBranch: boolean;
  currentStatus: string | null | undefined;
  proposedStatus: string | null | undefined;
  eventTime: number | Date | null | undefined;
  routeDays: string[] | null | undefined;
}): boolean {
  if (!opts.lateCaptureBranch) return false;
  const current = String(opts.currentStatus ?? '').toLowerCase();
  const proposed = String(opts.proposedStatus ?? '').toLowerCase();
  if (current !== 'en_ruta' || !DEX_STATUSES.includes(proposed)) return false;
  const ms = opts.eventTime instanceof Date ? opts.eventTime.getTime() : Number(opts.eventTime || 0);
  if (!ms || !opts.routeDays?.length) return false;
  return opts.routeDays.includes(toHermosilloDateString(new Date(ms)));
}
