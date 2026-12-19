import { DeleteDateColumn, Column, Entity, ManyToOne, OneToMany, OneToOne, JoinColumn, PrimaryGeneratedColumn, BeforeInsert, Index } from 'typeorm';
import { Payment } from './payment.entity';
import { ShipmentStatus } from './shipment-status.entity';
import { Priority } from '../common/enums/priority.enum';
import { ShipmentStatusType } from '../common/enums/shipment-status-type.enum';
import { ShipmentType } from '../common/enums/shipment-type.enum';
import { Subsidiary } from './subsidiary.entity';
import { PackageDispatch } from './package-dispatch.entity';
import { Unloading } from './unloading.entity';

@Entity('shipment')
export class Shipment {
  @Index()
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  trackingNumber: string;

  @Index()
  @Column({
    type: 'enum',
    enum: ShipmentType,
    default: ShipmentType.FEDEX,
  })
  shipmentType: ShipmentType;

  @Column()
  recipientName: string;

  @Column()
  recipientAddress: string;

  @Column()
  recipientCity: string;

  @Column()
  recipientZip: string;

  // Combinar commitDate y commitTime en un solo campo
  @Column({ type: 'datetime' })
  commitDateTime: Date;

  @Column()
  recipientPhone: string;

  @Index()
  @Column({
    type: 'enum',
    enum: ShipmentStatusType,
    default: ShipmentStatusType.PENDIENTE,
  })
  status: ShipmentStatusType;

  @Column({
    type: 'enum',
    enum: Priority,
    default: Priority.BAJA,
  })
  priority: Priority;

  @OneToOne(() => Payment, { cascade: true })
  @JoinColumn()
  payment: Payment;

  @OneToMany(() => ShipmentStatus, status => status.shipment, { cascade: true })
  statusHistory: ShipmentStatus[];

  @Column({ nullable: true })
  consNumber: string;

  @Column({ default: '' })
  receivedByName: string;

  @Column({ type: 'datetime', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  /** Usuario que dio de alta el envío (auditoría). */
  @Column({ type: 'char', length: 36, nullable: true })
  createdById?: string;

  @ManyToOne(() => Subsidiary, { nullable: true })
  @JoinColumn({ name: 'subsidiaryId' })
  subsidiary: Subsidiary;

  @Index()
  @Column({ nullable: true, default: null })
  consolidatedId: string;

  /** Cuándo NOS DIERON el paquete (primera vez: desembarque o primer inventario; mig 133). */
  @Column({ type: 'datetime', nullable: true, default: null })
  receivedAt?: Date | null;

  /** De dónde sale `receivedAt`: desembarque | inventario | estatus | consolidado. */
  @Column({ type: 'varchar', length: 16, nullable: true, default: null })
  receivedSource?: string | null;

  /** Baja lógica en cascada al dar de baja su consolidado. */
  @Column({ default: true })
  active: boolean;

  /**
   * Calculada en MySQL a partir de `active` (columna VIRTUAL, mig 1786000000098). Como
   * @DeleteDateColumn, TypeORM oculta solas las guías dadas de baja en find/QueryBuilder/joins.
   * Nunca se escribe: la baja/alta sigue siendo `active`. Para verlas: `withDeleted: true`.
   */
  @DeleteDateColumn({ type: 'datetime', nullable: true, insert: false, update: false, select: false,
    generatedType: 'VIRTUAL', asExpression: "IF(`active` = 0, '2000-01-01 00:00:00', NULL)" })
  inactiveAt?: Date | null;

  @Column({ nullable: true, default: false})
  isHighValue: boolean;

  @ManyToOne(() => PackageDispatch, packageDispatch => packageDispatch.shipments, {
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'routeId' })
  packageDispatch?: PackageDispatch;

  @ManyToOne(() => Unloading, unloading => unloading.shipments, {
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'unloadingId' })
  unloading?: Unloading;

  /**
   * Identificador único global de FedEx para evitar colisiones 
   * con números de guía reciclados.
   */
  @Index() // Esto crea el índice en la base de datos automáticamente
  @Column({ type: 'varchar', length: 255, nullable: true})
  fedexUniqueId: string;

  /**
   * Código del transportista (ej: FDXE para Express, FDXG para Ground).
   * Ayuda a que la API de FedEx responda más rápido al no tener que buscar en todas sus redes.
   */
  @Column({ type: 'varchar', length: 50, nullable: true})
  carrierCode: string;

  @Index()
  @Column({ type: 'varchar', length: 255, nullable: true })
  dhlUniqueId: string;

  @BeforeInsert()
  setDefaults() {
    this.createdAt = new Date(); // Fecha en UTC (asegúrate de que el servidor esté en UTC)
  }
}