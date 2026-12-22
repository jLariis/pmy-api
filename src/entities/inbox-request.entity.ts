import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { RequestRule, RequestType } from '../inbox-requests/request-rules.util';
import type { Situation } from '../inbox-requests/request-guide.util';

/** Petición de FedEx/DHL sobre guías concretas (correo sin consolidado). Un hilo de respuestas = una solicitud. */
@Entity('inbox_request')
@Index('IDX_inbox_request_status', ['status', 'receivedAt'])
@Index('IDX_inbox_request_thread', ['threadKey', 'receivedAt'])
export class InboxRequest {
  @PrimaryGeneratedColumn('uuid') id: string;
  /** Primer correo del hilo. */
  @Column({ type: 'varchar', length: 36 }) inboxMessageId: string;
  @Column({ type: 'varchar', length: 10, default: 'fedex' }) carrier: 'fedex' | 'dhl';
  /** Asunto sin RE:/RV: y normalizado. */
  @Column({ type: 'varchar', length: 190 }) threadKey: string;
  @Column({ type: 'varchar', length: 998 }) subject: string;
  @Column({ type: 'varchar', length: 320 }) fromAddress: string;
  @Column({ type: 'varchar', length: 255, nullable: true }) fromName: string | null;
  @Column({ type: 'varchar', length: 12 }) type: RequestType;
  @Column({ type: 'varchar', length: 36, nullable: true }) subsidiaryId: string | null;
  @Column({ type: 'varchar', length: 10, nullable: true }) subsidiarySource: 'guias' | 'correo' | 'manual' | null;
  @Column({ type: 'datetime' }) receivedAt: Date;
  /** Último correo de FedEx/DHL (los nuestros no cuentan). */
  @Column({ type: 'datetime' }) lastMessageAt: Date;
  /** Límite para responder, escrito en el correo. */
  @Column({ type: 'datetime', nullable: true }) deadlineAt: Date | null;
  @Column({ type: 'varchar', length: 10, default: 'abierta' }) status: 'abierta' | 'resuelta';
  @Column({ type: 'datetime', nullable: true }) resolvedAt: Date | null;
  /** null con status resuelta = la cerró el sistema. */
  @Column({ type: 'varchar', length: 36, nullable: true }) resolvedById: string | null;
  @Column({ type: 'varchar', length: 500, nullable: true }) resolvedNote: string | null;
  @Column({ type: 'datetime', nullable: true }) validatedAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) reopenedAt: Date | null;

  /** Primera respuesta nuestra después del último correo de FedEx; null = falta responder. */
  @Column({ type: 'datetime', nullable: true }) firstAnsweredAt: Date | null;
  /** Última respuesta nuestra; con firstAnsweredAt en null, FedEx volvió a escribir. */
  @Column({ type: 'datetime', nullable: true }) answeredAt: Date | null;
  @Column({ type: 'varchar', length: 255, nullable: true }) answeredByName: string | null;

  @Column({ type: 'datetime', nullable: true }) managerNotifiedAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) managerClaimAt: Date | null;
  @Column({ type: 'int', default: 0 }) managerAttempts: number;
  @Column({ type: 'varchar', length: 500, nullable: true }) managerError: string | null;
  /** Destinatarios que ya recibieron el aviso en curso (para no repetirles si otro falló). */
  @Column({ type: 'json', nullable: true }) managerDelivered: string[] | null;
  @Column({ type: 'datetime', nullable: true }) limitNotifiedAt: Date | null;
  @CreateDateColumn() createdAt: Date;
  @UpdateDateColumn() updatedAt: Date;
}

/** Una guía de la solicitud (una sola vez aunque esté repetida en el sistema). */
@Entity('inbox_request_guide')
@Index('UQ_inbox_request_guide', ['requestId', 'trackingNumber'], { unique: true })
@Index('IDX_inbox_request_guide_dispatch', ['dispatchId'])
export class InboxRequestGuide {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 36 }) requestId: string;
  @Column({ type: 'varchar', length: 40 }) trackingNumber: string;
  /** Registro vigente (paquete o pieza de carga F2). */
  @Column({ type: 'varchar', length: 36, nullable: true }) recordId: string | null;
  @Column({ type: 'varchar', length: 10, nullable: true }) recordKind: 'shipment' | 'charge' | null;
  /** Elegido por una persona cuando había duda. */
  @Column({ type: 'varchar', length: 36, nullable: true }) chosenRecordId: string | null;
  @Column({ type: 'int', default: 0 }) recordsCount: number;
  @Column({ type: 'varchar', length: 12, default: 'revisar' }) situation: Situation;
  @Column({ type: 'varchar', length: 255, nullable: true }) reason: string | null;
  @Column({ type: 'boolean', default: false }) maxPriority: boolean;
  @Column({ type: 'varchar', length: 40, nullable: true }) systemStatus: string | null;
  @Column({ type: 'varchar', length: 40, nullable: true }) fedexStatus: string | null;
  @Column({ type: 'datetime', nullable: true }) fedexEventAt: Date | null;
  /** Última respuesta buena de FedEx. */
  @Column({ type: 'datetime', nullable: true }) fedexCheckedAt: Date | null;
  /** Desde cuándo no responde (null = respondió). */
  @Column({ type: 'datetime', nullable: true }) fedexFailingSince: Date | null;
  /** Salida a ruta abierta en la que va. */
  @Column({ type: 'varchar', length: 36, nullable: true }) dispatchId: string | null;

  @Column({ type: 'datetime', nullable: true }) driverNotifiedAt: Date | null;
  /** Salida por la que se avisó: si sale en otra, se vuelve a avisar. */
  @Column({ type: 'varchar', length: 36, nullable: true }) driverNotifiedDispatchId: string | null;
  @Column({ type: 'varchar', length: 255, nullable: true }) driverNotifiedName: string | null;
  @Column({ type: 'datetime', nullable: true }) driverClaimAt: Date | null;
  @Column({ type: 'int', default: 0 }) driverAttempts: number;
  @Column({ type: 'varchar', length: 500, nullable: true }) driverError: string | null;
  /** Ya va incluida en un aviso a encargados. */
  @Column({ type: 'datetime', nullable: true }) managerNotifiedAt: Date | null;
  /** Pasó a DEX después de recibir la solicitud. */
  @Column({ type: 'datetime', nullable: true }) dexAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) dexNotifiedAt: Date | null;
  @CreateDateColumn() createdAt: Date;
}

/** Respuesta nuestra a una solicitud: un correo propio o, sin correo, marcada a mano. */
@Entity('inbox_request_answer')
@Index('UQ_inbox_request_answer', ['requestId', 'inboxMessageId'], { unique: true })
export class InboxRequestAnswer {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 36 }) requestId: string;
  @Column({ type: 'varchar', length: 36, nullable: true }) inboxMessageId: string | null;
  @Column({ type: 'datetime' }) answeredAt: Date;
  @Column({ type: 'varchar', length: 255 }) byName: string;
  @Column({ type: 'varchar', length: 500, nullable: true }) note: string | null;
  @CreateDateColumn() createdAt: Date;
}

/** Configuración (una sola fila). Los avisos arrancan apagados. */
@Entity('inbox_request_settings')
export class InboxRequestSettings {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'boolean', default: false }) driversEnabled: boolean;
  @Column({ type: 'boolean', default: false }) managersEnabled: boolean;
  /** Cuándo se prendió cada aviso: los correos anteriores no se avisan solos. */
  @Column({ type: 'datetime', nullable: true }) driversEnabledAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) managersEnabledAt: Date | null;
  @Column({ type: 'json' }) rules: RequestRule[];
  /** Correos o dominios propios: sus "RV:" crean solicitudes y sus "RE:" las responden. */
  @Column({ type: 'json' }) forwarders: string[];
  /** Días sin que FedEx escriba para cerrar "Aclarar" y "Referencias" ya respondidas (0 = nunca). */
  @Column({ type: 'int', default: 3 }) autoCloseDays: number;
  @UpdateDateColumn() updatedAt: Date;
}
