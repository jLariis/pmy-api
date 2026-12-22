import { MigrationInterface, QueryRunner } from 'typeorm';

/** Solicitudes "Respondida": nuestras respuestas unidas a cada solicitud y cierre automático. */
export class RequestAnswers1786000000135 implements MigrationInterface {
  name = 'RequestAnswers1786000000135';

  private readonly columns: [table: string, column: string, def: string][] = [
    ['inbox_request', 'firstAnsweredAt', 'datetime NULL'],
    ['inbox_request', 'answeredAt', 'datetime NULL'],
    ['inbox_request', 'answeredByName', 'varchar(255) NULL'],
    ['inbox_request', 'reopenedAt', 'datetime NULL'],
    ['inbox_request_settings', 'autoCloseDays', 'int NOT NULL DEFAULT 3'],
  ];

  private async has(q: QueryRunner, table: string, column: string): Promise<boolean> {
    const r: any[] = await q.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return r.length > 0;
  }

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS \`inbox_request_answer\` (
        \`id\` varchar(36) NOT NULL,
        \`requestId\` varchar(36) NOT NULL,
        \`inboxMessageId\` varchar(36) NULL,
        \`answeredAt\` datetime NOT NULL,
        \`byName\` varchar(255) NOT NULL,
        \`note\` varchar(500) NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`UQ_inbox_request_answer\` (\`requestId\`, \`inboxMessageId\`)
      ) ENGINE=InnoDB`);
    for (const [t, c, def] of this.columns) if (!(await this.has(q, t, c))) await q.query(`ALTER TABLE \`${t}\` ADD \`${c}\` ${def}`);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const [t, c] of this.columns) if (await this.has(q, t, c)) await q.query(`ALTER TABLE \`${t}\` DROP COLUMN \`${c}\``);
    await q.query('DROP TABLE IF EXISTS `inbox_request_answer`');
  }
}
