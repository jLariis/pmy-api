import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Respaldo de "Eliminar paquetes" (superadmin): una fila por paquete o guía de carga eliminado,
 * con motivo, usuario y el snapshot JSON de todas las filas borradas/anuladas.
 */
export class PackageDeletionLog1786000000124 implements MigrationInterface {
  name = 'PackageDeletionLog1786000000124';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS \`package_deletion_log\` (
        \`id\` varchar(36) NOT NULL,
        \`packageType\` varchar(20) NOT NULL,
        \`packageId\` char(36) NOT NULL,
        \`trackingNumber\` varchar(255) NOT NULL,
        \`consolidatedId\` char(36) NULL,
        \`consNumber\` varchar(255) NULL,
        \`subsidiaryId\` char(36) NULL,
        \`subsidiaryName\` varchar(255) NULL,
        \`reason\` text NOT NULL,
        \`deletedById\` char(36) NULL,
        \`deletedByName\` varchar(255) NULL,
        \`summary\` json NOT NULL,
        \`snapshot\` json NOT NULL,
        \`createdAt\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        INDEX \`IDX_pdl_tracking\` (\`trackingNumber\`),
        INDEX \`IDX_pdl_cons\` (\`consNumber\`),
        INDEX \`IDX_pdl_created\` (\`createdAt\`)
      ) ENGINE=InnoDB
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `package_deletion_log`');
  }
}
