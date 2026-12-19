import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cuándo NOS DIERON el paquete (`receivedAt`) y de dónde sale ese dato (`receivedSource`), en
 * `shipment` y `charge_shipment`. Sirve para saber si un paquete llegó vencido (FedEx/DHL) o se nos
 * venció teniéndolo (ver common/expiry-origin.util).
 *
 * Desde ahora lo pone el desembarque (o, si nunca se desembarcó, el primer inventario que lo cuenta),
 * siempre la PRIMERA vez. Aquí se llena lo histórico, de lo más confiable a lo menos:
 *   1. primer desembarque (historial "Ingreso a bodega mediante desembarque…")
 *   2. primer inventario que lo contó, si fue antes
 *   3. primer estatus real "en bodega" / "recibido en bodega" (sin confirmaciones de inventario)
 *   4. fecha del consolidado
 * Sin ninguno queda NULL (no se juzga su vencimiento).
 */
export class PackageReceivedAt1786000000133 implements MigrationInterface {
  name = 'PackageReceivedAt1786000000133';

  private async hasColumn(q: QueryRunner, table: string, column: string) {
    const r: any[] = await q.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, column],
    );
    return Number(r?.[0]?.n) > 0;
  }

  public async up(q: QueryRunner): Promise<void> {
    const targets: { table: string; fk: string; join: string; joinFk: string }[] = [
      { table: 'shipment', fk: 'shipmentId', join: 'inventory_shipment', joinFk: 'shipmentId' },
      { table: 'charge_shipment', fk: 'chargeShipmentId', join: 'inventory_charge_shipments', joinFk: 'chargeShipmentId' },
    ];
    const realMovement =
      "((ss.source IS NULL OR ss.source <> 'inventory') AND (ss.notes IS NULL OR ss.notes NOT LIKE '%confirmado en inventario f_sico%'))";

    for (const { table, fk, join, joinFk } of targets) {
      if (!(await this.hasColumn(q, table, 'receivedAt'))) {
        await q.query(`ALTER TABLE \`${table}\` ADD COLUMN \`receivedAt\` datetime NULL`);
      }
      if (!(await this.hasColumn(q, table, 'receivedSource'))) {
        await q.query(`ALTER TABLE \`${table}\` ADD COLUMN \`receivedSource\` varchar(16) NULL`);
      }

      // 1. Primer desembarque.
      await q.query(
        `UPDATE \`${table}\` t
           JOIN (SELECT ss.${fk} AS id, MIN(ss.timestamp) AS d FROM shipment_status ss
                  WHERE ss.${fk} IS NOT NULL AND ss.notes LIKE 'Ingreso a bodega mediante desembarque%'
                  GROUP BY ss.${fk}) x ON x.id = t.id
            SET t.receivedAt = x.d, t.receivedSource = 'desembarque'
          WHERE t.receivedAt IS NULL`,
      );
      // 2. Primer inventario que lo contó (si fue antes que el desembarque, o no hubo desembarque).
      await q.query(
        `UPDATE \`${table}\` t
           JOIN (SELECT j.${joinFk} AS id, MIN(i.inventoryDate) AS d FROM \`${join}\` j JOIN inventory i ON i.id = j.inventoryId
                  GROUP BY j.${joinFk}) x ON x.id = t.id
            SET t.receivedAt = x.d, t.receivedSource = 'inventario'
          WHERE t.receivedAt IS NULL OR x.d < t.receivedAt`,
      );
      // 3. Primer estatus real en bodega.
      await q.query(
        `UPDATE \`${table}\` t
           JOIN (SELECT ss.${fk} AS id, MIN(ss.timestamp) AS d FROM shipment_status ss
                  WHERE ss.${fk} IS NOT NULL AND ss.status IN ('en_bodega', 'recibido_en_bodega') AND ${realMovement}
                  GROUP BY ss.${fk}) x ON x.id = t.id
            SET t.receivedAt = x.d, t.receivedSource = 'estatus'
          WHERE t.receivedAt IS NULL`,
      );
      // 4. Fecha del consolidado.
      await q.query(
        `UPDATE \`${table}\` t JOIN consolidated c ON c.id = t.consolidatedId
            SET t.receivedAt = c.date, t.receivedSource = 'consolidado'
          WHERE t.receivedAt IS NULL AND c.date IS NOT NULL`,
      );
      // Sin nada de lo anterior se queda NULL: nunca estuvo físicamente con nosotros, así que
      // no se le atribuye vencimiento a nadie.
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of ['shipment', 'charge_shipment']) {
      await q.query(`ALTER TABLE \`${table}\` DROP COLUMN \`receivedSource\``);
      await q.query(`ALTER TABLE \`${table}\` DROP COLUMN \`receivedAt\``);
    }
  }
}
