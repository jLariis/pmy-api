import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Respaldo de cada paquete (`shipment`) o guía de carga (`charge_shipment`) eliminado desde
 * "Eliminar paquetes" (superadmin): quién, cuándo, por qué y TODAS las filas borradas/anuladas
 * en `snapshot` (por tabla), para poder consultarlas o restaurarlas a mano.
 */
@Entity('package_deletion_log')
export class PackageDeletionLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** shipment | charge_shipment */
  @Column({ type: 'varchar', length: 20 })
  packageType: string;

  @Column({ type: 'char', length: 36 })
  packageId: string;

  @Index('IDX_pdl_tracking')
  @Column({ type: 'varchar', length: 255 })
  trackingNumber: string;

  @Column({ type: 'char', length: 36, nullable: true })
  consolidatedId: string | null;

  @Index('IDX_pdl_cons')
  @Column({ type: 'varchar', length: 255, nullable: true })
  consNumber: string | null;

  @Column({ type: 'char', length: 36, nullable: true })
  subsidiaryId: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  subsidiaryName: string | null;

  @Column({ type: 'text' })
  reason: string;

  @Column({ type: 'char', length: 36, nullable: true })
  deletedById: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  deletedByName: string | null;

  /** Conteo por tabla de lo borrado y monto de ingreso anulado. */
  @Column({ type: 'json' })
  summary: Record<string, unknown>;

  /** Filas completas tal como estaban antes de borrar: `{ tabla: fila[] }`. */
  @Column({ type: 'json' })
  snapshot: Record<string, unknown[]>;

  @Index('IDX_pdl_created')
  @Column({ type: 'datetime', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
