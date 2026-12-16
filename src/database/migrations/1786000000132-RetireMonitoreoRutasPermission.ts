import { MigrationInterface, QueryRunner } from 'typeorm';
import { randomUUID } from 'crypto';

/**
 * Retira el Monitoreo de Rutas experimental: lo sustituyó Monitoreo en vivo.
 *  - Borra el permiso `monitoreoRutas` y sus asignaciones (por rol y por usuario).
 *  - Renombra `monitoreoEnVivo` a "Monitoreo en vivo" (ya no hay "v2").
 * `down` restaura el permiso (solo superadmin, como estaba) y el nombre anterior.
 */
export class RetireMonitoreoRutasPermission1786000000132 implements MigrationInterface {
  name = 'RetireMonitoreoRutasPermission1786000000132';

  public async up(q: QueryRunner): Promise<void> {
    const perms: any[] = await q.query('SELECT `id` FROM `permission` WHERE `code` = ?', ['monitoreoRutas']);
    for (const p of perms) {
      await q.query('DELETE FROM `role_permissions` WHERE `permissionId` = ?', [p.id]);
      await q.query('DELETE FROM `user_permission` WHERE `permissionId` = ?', [p.id]);
      await q.query('DELETE FROM `permission` WHERE `id` = ?', [p.id]);
    }
    await q.query('UPDATE `permission` SET `name` = ? WHERE `code` = ?', ['Monitoreo en vivo', 'monitoreoEnVivo']);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('UPDATE `permission` SET `name` = ? WHERE `code` = ?', ['Monitoreo en vivo v2', 'monitoreoEnVivo']);
    const found: any[] = await q.query('SELECT `id` FROM `permission` WHERE `code` = ?', ['monitoreoRutas']);
    if (found.length) return;
    const pid = randomUUID();
    await q.query(
      'INSERT INTO `permission` (`id`, `code`, `name`, `groupName`, `description`) VALUES (?, ?, ?, ?, ?)',
      [pid, 'monitoreoRutas', 'Monitoreo de Rutas (experimental)', 'Sistema', ''],
    );
    const roles: any[] = await q.query('SELECT `id` FROM `role` WHERE `key` = ?', ['superadmin']);
    for (const r of roles) await q.query('INSERT INTO `role_permissions` (`roleId`, `permissionId`) VALUES (?, ?)', [r.id, pid]);
  }
}
