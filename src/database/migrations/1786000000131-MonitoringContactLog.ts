import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Monitoreo en vivo v2: registro de contactos (llamada / WhatsApp) al chofer o al
 * cliente hechos desde la pantalla. Tabla nueva; no toca tablas existentes.
 */
export class MonitoringContactLog1786000000131 implements MigrationInterface {
  name = 'MonitoringContactLog1786000000131';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS \`monitoring_contact_log\` (
        \`id\` varchar(36) NOT NULL,
        \`dispatchId\` char(36) NOT NULL,
        \`subsidiaryId\` char(36) NULL,
        \`targetType\` varchar(10) NOT NULL,
        \`targetName\` varchar(255) NOT NULL,
        \`phone\` varchar(40) NOT NULL,
        \`channel\` varchar(12) NOT NULL,
        \`template\` varchar(40) NULL,
        \`message\` text NULL,
        \`trackingNumber\` varchar(255) NULL,
        \`stopKey\` varchar(600) NULL,
        \`createdById\` char(36) NULL,
        \`createdByName\` varchar(255) NULL,
        \`createdAt\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        INDEX \`IDX_mcl_dispatch\` (\`dispatchId\`),
        INDEX \`IDX_mcl_created\` (\`createdAt\`)
      ) ENGINE=InnoDB
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `monitoring_contact_log`');
  }
}
