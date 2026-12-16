import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Registro de contactos hechos desde Monitoreo en vivo v2: cada vez que alguien
 * llama o abre WhatsApp hacia el chofer o hacia un cliente queda una fila (quién,
 * a quién, por qué medio y con qué mensaje). Se muestra en la actividad de la ruta.
 * El envío en sí lo hace la persona desde su teléfono / WhatsApp; aquí solo se registra.
 */
@Entity('monitoring_contact_log')
export class MonitoringContactLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Salida a ruta (package_dispatch.id). */
  @Index('IDX_mcl_dispatch')
  @Column({ type: 'char', length: 36 })
  dispatchId: string;

  @Column({ type: 'char', length: 36, nullable: true })
  subsidiaryId: string | null;

  /** driver | customer */
  @Column({ type: 'varchar', length: 10 })
  targetType: 'driver' | 'customer';

  @Column({ type: 'varchar', length: 255 })
  targetName: string;

  @Column({ type: 'varchar', length: 40 })
  phone: string;

  /** call | whatsapp */
  @Column({ type: 'varchar', length: 12 })
  channel: 'call' | 'whatsapp';

  /** Plantilla usada (en_camino, no_localizado, reprogramar, avance, sin_actividad, cierre) o null si fue libre. */
  @Column({ type: 'varchar', length: 40, nullable: true })
  template: string | null;

  @Column({ type: 'text', nullable: true })
  message: string | null;

  /** Guía de referencia cuando el contacto es a un cliente. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  trackingNumber: string | null;

  /** Parada (destinatario|dirección|CP) cuando el contacto es a un cliente. */
  @Column({ type: 'varchar', length: 600, nullable: true })
  stopKey: string | null;

  @Column({ type: 'char', length: 36, nullable: true })
  createdById: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  createdByName: string | null;

  @Index('IDX_mcl_created')
  @Column({ type: 'datetime', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
