import { DataSource } from 'typeorm';
import { OutboundType } from 'src/common/enums/outbound-type.enum';
import { WarehouseOutbound } from 'src/entities/warehouse-outbound.entity';

/** Nota que deja en cada guía una transferencia entre bodegas (WarehouseService.createTransfer). */
export const TRANSFER_NOTE = /^transferencia en ruta/i;

const MARGIN_MS = 5 * 60 * 1000;

/**
 * `warehouse_outbound.createdAt` lo llena MySQL con SU reloj (CURRENT_TIMESTAMP) y la nota lleva la
 * hora UTC de la app: si el servidor MySQL está en hora de Hermosillo difieren 7 h; si está en UTC, 0.
 */
const CLOCK_OFFSETS_MS = [0, 7 * 60 * 60 * 1000];

const sameMoment = (outboundAt: Date, noteAt: Date): boolean =>
  CLOCK_OFFSETS_MS.some((offset) => Math.abs(outboundAt.getTime() + offset - noteAt.getTime()) <= MARGIN_MS);

/**
 * Salidas de bodega que hicieron esas transferencias. La guía no guarda su FK: se buscan las
 * transferencias hechas a esa hora y se confirma que la guía venga en su lista.
 */
export async function loadTransferOutbounds(ds: DataSource, times: Date[]): Promise<WarehouseOutbound[]> {
  if (!times.length) return [];
  const windows: { from: number; to: number }[] = [];
  const moments = times.flatMap((d) => CLOCK_OFFSETS_MS.map((offset) => d.getTime() - offset));
  for (const t of moments.sort((a, b) => a - b)) {
    const last = windows[windows.length - 1];
    if (last && t - MARGIN_MS <= last.to) last.to = t + MARGIN_MS;
    else windows.push({ from: t - MARGIN_MS, to: t + MARGIN_MS });
  }
  const qb = ds
    .getRepository(WarehouseOutbound)
    .createQueryBuilder('o')
    .leftJoinAndSelect('o.drivers', 'dr')
    .leftJoinAndSelect('o.vehicle', 'v')
    .leftJoinAndSelect('o.createdBy', 'u')
    .leftJoinAndSelect('o.warehouse', 'w')
    .where('o.type = :type', { type: OutboundType.TRANSFER });
  const params: Record<string, Date> = {};
  const sql = windows.map((w, i) => {
    params[`f${i}`] = new Date(w.from);
    params[`t${i}`] = new Date(w.to);
    return `o.createdAt BETWEEN :f${i} AND :t${i}`;
  });
  return qb.andWhere(`(${sql.join(' OR ')})`, params).getMany();
}

/** La transferencia que movió esa guía a esa hora. */
export function findTransferOutbound(outbounds: WarehouseOutbound[], recordId: string, at: Date): WarehouseOutbound | undefined {
  return outbounds.find(
    (o) =>
      sameMoment(new Date(o.createdAt), at) &&
      Array.isArray(o.shipments) &&
      o.shipments.some((s: any) => s?.id === recordId),
  );
}
