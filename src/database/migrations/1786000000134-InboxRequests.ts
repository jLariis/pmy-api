import { randomUUID } from 'crypto';
import { MigrationInterface, QueryRunner } from 'typeorm';
import { DRIVER_TEMPLATES } from '../../inbox-requests/request-messages.util';

/**
 * Solicitudes de la Bandeja (correos sin consolidado): solicitud, sus guías y configuración.
 * En inbox_message solo agrega a qué solicitud pertenece cada correo. Los avisos quedan apagados.
 */
export class InboxRequests1786000000134 implements MigrationInterface {
  name = 'InboxRequests1786000000134';

  private async hasColumn(q: QueryRunner, column: string): Promise<boolean> {
    const r: any[] = await q.query(
      `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbox_message' AND COLUMN_NAME = ?`, [column]);
    return r.length > 0;
  }

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS \`inbox_request\` (
        \`id\` varchar(36) NOT NULL,
        \`inboxMessageId\` varchar(36) NOT NULL,
        \`carrier\` varchar(10) NOT NULL DEFAULT 'fedex',
        \`threadKey\` varchar(190) NOT NULL,
        \`subject\` varchar(998) NOT NULL,
        \`fromAddress\` varchar(320) NOT NULL,
        \`fromName\` varchar(255) NULL,
        \`type\` varchar(12) NOT NULL,
        \`subsidiaryId\` varchar(36) NULL,
        \`subsidiarySource\` varchar(10) NULL,
        \`receivedAt\` datetime NOT NULL,
        \`lastMessageAt\` datetime NOT NULL,
        \`deadlineAt\` datetime NULL,
        \`status\` varchar(10) NOT NULL DEFAULT 'abierta',
        \`resolvedAt\` datetime NULL,
        \`resolvedById\` varchar(36) NULL,
        \`resolvedNote\` varchar(500) NULL,
        \`validatedAt\` datetime NULL,
        \`managerNotifiedAt\` datetime NULL,
        \`managerClaimAt\` datetime NULL,
        \`managerAttempts\` int NOT NULL DEFAULT 0,
        \`managerError\` varchar(500) NULL,
        \`managerDelivered\` json NULL,
        \`limitNotifiedAt\` datetime NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        INDEX \`IDX_inbox_request_status\` (\`status\`, \`receivedAt\`),
        INDEX \`IDX_inbox_request_thread\` (\`threadKey\`, \`receivedAt\`)
      ) ENGINE=InnoDB`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS \`inbox_request_guide\` (
        \`id\` varchar(36) NOT NULL,
        \`requestId\` varchar(36) NOT NULL,
        \`trackingNumber\` varchar(40) NOT NULL,
        \`recordId\` varchar(36) NULL,
        \`recordKind\` varchar(10) NULL,
        \`chosenRecordId\` varchar(36) NULL,
        \`recordsCount\` int NOT NULL DEFAULT 0,
        \`situation\` varchar(12) NOT NULL DEFAULT 'revisar',
        \`reason\` varchar(255) NULL,
        \`maxPriority\` tinyint NOT NULL DEFAULT 0,
        \`systemStatus\` varchar(40) NULL,
        \`fedexStatus\` varchar(40) NULL,
        \`fedexEventAt\` datetime NULL,
        \`fedexCheckedAt\` datetime NULL,
        \`fedexFailingSince\` datetime NULL,
        \`dispatchId\` varchar(36) NULL,
        \`driverNotifiedAt\` datetime NULL,
        \`driverNotifiedDispatchId\` varchar(36) NULL,
        \`driverNotifiedName\` varchar(255) NULL,
        \`driverClaimAt\` datetime NULL,
        \`driverAttempts\` int NOT NULL DEFAULT 0,
        \`driverError\` varchar(500) NULL,
        \`managerNotifiedAt\` datetime NULL,
        \`dexAt\` datetime NULL,
        \`dexNotifiedAt\` datetime NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`UQ_inbox_request_guide\` (\`requestId\`, \`trackingNumber\`),
        INDEX \`IDX_inbox_request_guide_dispatch\` (\`dispatchId\`)
      ) ENGINE=InnoDB`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS \`inbox_request_settings\` (
        \`id\` varchar(36) NOT NULL,
        \`driversEnabled\` tinyint NOT NULL DEFAULT 0,
        \`managersEnabled\` tinyint NOT NULL DEFAULT 0,
        \`driversEnabledAt\` datetime NULL,
        \`managersEnabledAt\` datetime NULL,
        \`rules\` json NOT NULL,
        \`forwarders\` json NOT NULL,
        \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB`);
    if (!(await this.hasColumn(q, 'requestId')))
      await q.query('ALTER TABLE `inbox_message` ADD `requestId` varchar(36) NULL, ADD INDEX `IDX_inbox_message_request` (`requestId`)');
    if (!(await this.hasColumn(q, 'requestCheckedAt'))) await q.query('ALTER TABLE `inbox_message` ADD `requestCheckedAt` datetime NULL');
    for (const [type, t] of Object.entries(DRIVER_TEMPLATES))
      await q.query('INSERT IGNORE INTO `whatsapp_templates` (`id`, `key`, `name`, `body`, `active`) VALUES (?, ?, ?, ?, 1)', [randomUUID(), `solicitud_${type}`, t.name, t.body]);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query("DELETE FROM `whatsapp_templates` WHERE `key` IN ('solicitud_entregar','solicitud_regresar','solicitud_localizar')");
    if (await this.hasColumn(q, 'requestCheckedAt')) await q.query('ALTER TABLE `inbox_message` DROP COLUMN `requestCheckedAt`');
    if (await this.hasColumn(q, 'requestId')) await q.query('ALTER TABLE `inbox_message` DROP INDEX `IDX_inbox_message_request`, DROP COLUMN `requestId`');
    for (const t of ['inbox_request_settings', 'inbox_request_guide', 'inbox_request']) await q.query(`DROP TABLE IF EXISTS \`${t}\``);
  }
}
