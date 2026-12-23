import { MigrationInterface, QueryRunner } from 'typeorm';
import { randomUUID } from 'crypto';
import { RBAC_PERMISSIONS } from '../../auth/rbac/permission-catalog';

const CODE = 'reportes.estatusguias';

/**
 * Da de alta el permiso del reporte "Estatus de guías" con sus roles por defecto. A diferencia de
 * las Sync*Permission anteriores solo toca ESTE permiso: recorrer todo el catálogo volvería a
 * otorgar los que un superadmin haya quitado a un rol desde Configuración.
 */
export class SyncGuideStatusReportPermission1786000000136 implements MigrationInterface {
  name = 'SyncGuideStatusReportPermission1786000000136';

  public async up(q: QueryRunner): Promise<void> {
    const permission = RBAC_PERMISSIONS.find((p) => p.code === CODE);
    if (!permission) return;

    const found: any[] = await q.query('SELECT `id` FROM `permission` WHERE `code` = ?', [CODE]);
    if (found.length) return;

    const id = randomUUID();
    await q.query(
      'INSERT INTO `permission` (`id`, `code`, `name`, `groupName`, `description`) VALUES (?, ?, ?, ?, ?)',
      [id, CODE, permission.name, permission.groupName, ''],
    );
    const roles: any[] = await q.query(
      `SELECT \`id\` FROM \`role\` WHERE \`key\` IN (${permission.roles.map(() => '?').join(',')})`,
      permission.roles,
    );
    for (const role of roles) {
      await q.query('INSERT INTO `role_permissions` (`roleId`, `permissionId`) VALUES (?, ?)', [role.id, id]);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const perms: any[] = await q.query('SELECT `id` FROM `permission` WHERE `code` = ?', [CODE]);
    for (const p of perms) {
      await q.query('DELETE FROM `role_permissions` WHERE `permissionId` = ?', [p.id]);
      await q.query('DELETE FROM `permission` WHERE `id` = ?', [p.id]);
    }
  }
}
