import { resolveDayRange } from 'src/common/pagination.util';
import { canonicalFedexExceptionCode } from 'src/common/fedex-exception-code.util';
import { Injectable, Logger, BadRequestException, InternalServerErrorException, Optional } from '@nestjs/common';
import { AuditService } from 'src/audit/audit.service';
import { applyManualChanges } from './pre-closure/apply-manual-changes';
import { VehicleKmsService } from 'src/maintenance/vehicle-kms.service';
import { CreateRouteclosureDto } from './dto/create-routeclosure.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { RouteClosure } from 'src/entities/route-closure.entity';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { GroupClosureInput, GroupDispatchInfo, groupClosureProblem, splitGroupClosure } from './group-closure.util';
import { ValidateTrackingsForClosureDto } from './dto/validate-trackings-for-closure';
import { PackageDispatch } from 'src/entities/package-dispatch.entity';
import { ValidatedPackageDispatchDto } from 'src/package-dispatch/dto/validated-package-dispatch.dto';
import { ShipmentStatusType } from 'src/common/enums/shipment-status-type.enum';
import { DhlStatusType } from 'src/common/enums/dhl-status-type.enum';
import { mapDhlCodeToInternal } from 'src/utils/dhl.utils';
import { RouteClosurePackage as RouteClosureSnapshotRow } from 'src/entities/route-closure-package.entity';
import { ShipmentStatus, Collection, Shipment, Income, ChargeShipment, ShipmentNotInFiles, User } from 'src/entities';
import { DispatchStatus } from 'src/common/enums/dispatch-enum';
import { MailService } from 'src/mail/mail.service';
import { fromZonedTime } from 'date-fns-tz';
import { hermosilloDayStartFromInstant, toHermosilloDateString } from 'src/common/utils';
import { routeDayOf } from 'src/tracking-sync/closure-stuck-resolver.util';
import { loadRouteWindowContext, routeWindowKey } from 'src/package-dispatch/route-window.query';
import { ShipmentType } from 'src/common/enums/shipment-type.enum';
import { IncomeStatus } from 'src/common/enums/income-status.enum';
import { IncomeSourceType } from 'src/common/enums/income-source-type.enum';
import { FedexService } from 'src/shipments/fedex.service';
import { TemplateService } from 'src/documents/template.service';
import { buildRouteClosureData, RouteClosureInput, RouteClosurePackage, RouteClosureNoVanPackage } from 'src/documents/data/route-closure.mapper';
import { noVanIncomeDecision, noVanOutcomeFromTrack, NoVanFedexOutcome } from './novan-income.util';
import { TrackingCompareService } from 'src/tracking-sync/tracking-compare.service';
import { ApplyActor } from 'src/tracking-sync/sinks/persistent-sync.sink';
import { TrackableKind } from 'src/tracking-sync/tracking-sync.types';
import { ApplyOutcome } from 'src/tracking-sync/compare.types';
import { reconcileShipmentIncomeAction, ExistingShipmentIncome } from './income-reconcile.util';
import { selectClosureIncomeEvent } from './closure-income-event.util';
import { shipmentIncomeWhere } from 'src/common/shipment-income-where.util';
import { siblingIncomesSinceCreated } from 'src/common/sibling-income.util';
import { weekRange } from 'src/tracking-sync/income/week.util';
import { selectLatestGeneration } from 'src/consolidador/logic/fedex-day-outcome.util';

/** Reconciliaciones de cierre en curso por salida a ruta (ver reconcileRouteWithFedex). */
const reconcilesInFlight = new Map<string, Promise<any>>();

@Injectable()
export class RouteclosureService {
  private readonly logger = new Logger(RouteclosureService.name);

  constructor(
    @InjectRepository(RouteClosure)
    private readonly routeClouseRepository: Repository<RouteClosure>,
    @InjectRepository(PackageDispatch)
    private readonly packageDispatchRepository: Repository<PackageDispatch>,
    private readonly mailService: MailService,
    private readonly fedexService: FedexService,
    private readonly dataSource: DataSource,
    private readonly templateService: TemplateService,
    private readonly trackingCompare: TrackingCompareService,
    @Optional() private readonly vehicleKms?: VehicleKmsService,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  /**
   * AL ABRIR el cierre a ruta: reconcilia contra FedEx el último estatus de TODAS las guías
   * de la salida (shipments normales Y F2/charge), y PERSISTE el estatus correcto (historial
   * + status) vía tracking-sync (selección de generación + candado de terminal + idempotente
   * + auditado). Así el `EN_RUTA` interno recién puesto ya no le gana al estatus real de FedEx
   * del mismo día (bug histórico del cierre).
   *
   * Regla 31.5: si la ruta es `is315` (todo F2), NO se revalidan los shipments normales, solo
   * los F2. Nunca lanza por FedEx (cada guía resuelve su outcome), para no romper la apertura.
   *
   * Una sola reconciliación por salida a la vez: si llega otra petición de la misma ruta mientras
   * corre (el cierre se abrió dos veces, o la pantalla re-disparó la carga), espera y recibe el
   * mismo resultado. Dos corridas paralelas veían "sin ingreso" al mismo tiempo y cada una creaba
   * el suyo: ingresos duplicados en el mismo segundo (Santa Ana 383781147421, Sonoyta 05-oct).
   */
  async reconcileRouteWithFedex(packageDispatchId: string, actor: ApplyActor) {
    const running = reconcilesInFlight.get(packageDispatchId);
    if (running) {
      this.logger.warn(`⏳ [RouteClosure] Ya hay una reconciliación de la ruta ${packageDispatchId} en curso; se reutiliza su resultado.`);
      return running;
    }
    const job = this.doReconcileRouteWithFedex(packageDispatchId, actor);
    reconcilesInFlight.set(packageDispatchId, job);
    try {
      return await job;
    } finally {
      reconcilesInFlight.delete(packageDispatchId);
    }
  }

  private async doReconcileRouteWithFedex(packageDispatchId: string, actor: ApplyActor) {
    const dispatch = await this.packageDispatchRepository.findOne({
      where: { id: packageDispatchId },
      relations: ['subsidiary'],
    });
    if (!dispatch) {
      throw new BadRequestException(`El despacho con ID ${packageDispatchId} no existe.`);
    }

    const kinds: TrackableKind[] = dispatch.is315 ? ['charge'] : ['shipment', 'charge'];
    this.logger.log(
      `🔄 [RouteClosure] Reconciliando ruta ${packageDispatchId} con FedEx (is315=${!!dispatch.is315}, kinds=${kinds.join(',')})...`,
    );

    // Una sola consulta a FedEx (lotes de 30) para las dos pasadas.
    const items = await this.trackingCompare.listRouteItems(packageDispatchId, kinds);
    const prefetched = await this.trackingCompare.prefetchRawSafe(items.map((it) => it.entity));
    const outcomes = await this.trackingCompare.applyByRoute(packageDispatchId, actor, { kinds, prefetched });

    // SEGUNDA PASADA (resolver de cierre, externo a applyByRoute): rescata las guías que el Time
    // Shield dejó pegadas en EN_RUTA aunque FedEx ya reportó el desenlace real del día operativo
    // (caso 383562128973: rechazado tomado ANTES de crear la ruta, cierre abierto días después).
    // Ancla la decisión al día operativo de la ruta, no a `hoy`. Solo sucursales de persistencia.
    const routeAnchor = dispatch.routeDate ?? dispatch.createdAt ?? null;
    const rescued = await this.trackingCompare.resolveStuckEnRutaForClosure(
      packageDispatchId,
      routeAnchor,
      actor,
      { kinds, prefetched },
    );

    // Funde los rescates sobre los outcomes base (por guía+tipo): el estatus forzado manda.
    const merged = this.mergeOutcomes(outcomes, rescued);
    const updated = merged.filter((o) => o.applied).length;
    this.logger.log(
      `✅ [RouteClosure] Reconciliación de ruta ${packageDispatchId}: ${updated}/${merged.length} guías actualizadas` +
        (rescued.length ? `, ${rescued.length} rescatadas de EN_RUTA pegado.` : '.'),
    );

    // Reconciliación de INGRESOS (solo shipments; is315 no toca nada; ENTREGADO > DEX mismo día).
    // Se corre sobre el set FUNDIDO para que los rescatados también generen su ingreso.
    const income = await this.reconcileRouteIncome(dispatch, merged, actor.userId);

    return {
      packageDispatchId,
      is315: !!dispatch.is315,
      total: merged.length,
      updated,
      rescued: rescued.length,
      incomeCreated: income.incomeCreated,
      incomeSuperseded: income.incomeSuperseded,
      outcomes: merged,
    };
  }

  /**
   * Funde los outcomes forzados por el resolver de cierre sobre los base de `applyByRoute`.
   * Clave por (trackingNumber, kind): un rescate reemplaza su outcome base (el estatus real
   * de FedEx manda sobre el EN_RUTA que el escudo había conservado).
   */
  private mergeOutcomes(base: ApplyOutcome[], forced: ApplyOutcome[]): ApplyOutcome[] {
    if (!forced.length) return base;
    const keyOf = (o: ApplyOutcome) => `${o.kind ?? 'shipment'}::${o.trackingNumber}`;
    const byKey = new Map(base.map((o) => [keyOf(o), o]));
    for (const f of forced) byKey.set(keyOf(f), f);
    return [...byKey.values()];
  }

  /**
   * Estatus "no entregado" que SÍ cobran (espejo de generateIncomes en shipments.service):
   * el resto de desenlaces no-entregados (03, 17, 84, operativos, etc.) no generan ingreso aquí.
   */
  private static readonly CHARGEABLE_NON_DELIVERY: ShipmentStatusType[] = [
    ShipmentStatusType.RECHAZADO,
    ShipmentStatusType.CLIENTE_NO_DISPONIBLE,
    ShipmentStatusType.DEVUELTO_A_FEDEX,
    ShipmentStatusType.NO_ENTREGADO,
  ];

  /** Deriva el outcome FedEx (para noVanIncomeDecision) desde el estatus reconciliado. */
  private buildOutcomeForIncome(o: ApplyOutcome, dex08Dates: Date[] = []): NoVanFedexOutcome {
    const status = o.toStatus;
    const delivered = status === ShipmentStatusType.ENTREGADO;
    const isChargeableDex =
      !delivered && !!status && RouteclosureService.CHARGEABLE_NON_DELIVERY.includes(status);
    return {
      trackingNumber: o.trackingNumber,
      delivered,
      dexCode: isChargeableDex ? (canonicalFedexExceptionCode(o.exceptionCode) || null) : null,
      resolved: !!status,
      dex08Dates,
    };
  }

  /** Instantes de los eventos 08 guardados de un shipment (para la regla de 3 visitas). */
  private async loadDex08Dates(shipmentId: string): Promise<Date[]> {
    const rows = await this.dataSource.getRepository(ShipmentStatus).find({
      select: { timestamp: true },
      where: { shipment: { id: shipmentId }, exceptionCode: In(['08', '08D']) },
    });
    return rows.map((r) => new Date(r.timestamp));
  }

  /**
   * Regla de sucursal `closureIncomeAtFedexEventTime` (Loreto, 2026-10-10): para cada guía (no
   * F2) toma del historial (`shipment_status.timestamp`) el evento que cobra su estatus —tal cual
   * lo registró FedEx— y fija con él `eventAt`/`exceptionCode` del outcome, aunque sea de un día
   * posterior al de la ruta. No depende de lo que devolvió la consulta a FedEx (una guía ya final
   * regresa sin evento) y nunca cae al día de la ruta: sin evento en la ventana [día de la ruta,
   * siguiente salida) la guía no cobra en este cierre.
   */
  private async anchorOutcomesToFedexEvent(
    dispatch: PackageDispatch,
    outcomes: ApplyOutcome[],
    routeDay: string | null,
  ): Promise<ApplyOutcome[]> {
    const windowCtx = await loadRouteWindowContext(this.dataSource, dispatch.id);
    const chargeable = new Set<string>([ShipmentStatusType.ENTREGADO, ...RouteclosureService.CHARGEABLE_NON_DELIVERY]);
    const result: ApplyOutcome[] = [];
    for (const o of outcomes) {
      if (o.kind === 'charge') continue;
      if (!o.toStatus || !chargeable.has(o.toStatus)) {
        result.push(o);
        continue;
      }
      const history = await this.dataSource.getRepository(ShipmentStatus).find({
        select: { status: true, timestamp: true, exceptionCode: true, notes: true },
        where: { shipment: { id: o.shipmentId } },
      });
      const event = selectClosureIncomeEvent({
        history,
        status: o.toStatus,
        exceptionCode: o.exceptionCode ?? null,
        routeDay,
        windowEnd: windowCtx.nextDispatchAt.get(routeWindowKey('shipment', o.shipmentId)) ?? null,
      });
      if (!event) {
        this.logger.log(
          `⏭️ [RouteClosure] ${o.trackingNumber}: sin evento "${o.toStatus}" en el historial dentro de la ventana de la ruta (${routeDay}); no cobra en este cierre.`,
        );
        continue;
      }
      result.push({
        ...o,
        eventAt: event.occurredAt.toISOString(),
        exceptionCode: event.exceptionCode ?? o.exceptionCode ?? null,
      });
    }
    return result;
  }

  /**
   * Reconcilia los INGRESOS de la ruta tras persistir estatus. Solo shipments (los charge/F2 no
   * cobran); `is315` no toca nada. Backfill de faltantes + precedencia ENTREGADO>DEX del mismo
   * día (actualiza la fila DEX en su lugar). Idempotente. Nunca lanza por guía.
   */
  private async reconcileRouteIncome(
    dispatch: PackageDispatch,
    outcomes: ApplyOutcome[],
    userId?: string,
  ): Promise<{ incomeCreated: number; incomeSuperseded: number }> {
    if (dispatch.is315) {
      this.logger.log('🟡 [RouteClosure] Ruta 31.5: no se reconcilian ingresos.');
      return { incomeCreated: 0, incomeSuperseded: 0 };
    }

    // Regla del cierre: "hasta el último estatus del día en que se realizó la ruta". Un evento
    // FedEx de OTRO día (la guía volvió a salir, DEX posterior) no cobra en el cierre de esta
    // ruta: le toca a la ruta/cron de ese día (caso 383934486493).
    // Con la opción de sucursal `closureUntilNextDispatch` (Vía Larga, Caborca…) la ventana va
    // desde el día de la ruta hasta que la guía sale en otra ruta: el entregado/DEX del día
    // siguiente sí cobra aquí (misma regla que la vista del cierre, ver selectRouteWindowEvent).
    const routeDay = routeDayOf(dispatch.routeDate ?? dispatch.createdAt ?? null);
    const untilNextDispatch = !!dispatch.subsidiary?.closureUntilNextDispatch;
    const windowCtx = untilNextDispatch ? await loadRouteWindowContext(this.dataSource, dispatch.id) : null;
    // Opción de sucursal `closureIncomeAtFedexEventTime` (Loreto): el ingreso se fecha con el
    // evento guardado en shipment_status, aunque sea de un día posterior al de la ruta.
    const shipmentOutcomes = dispatch.subsidiary?.closureIncomeAtFedexEventTime
      ? await this.anchorOutcomesToFedexEvent(dispatch, outcomes, routeDay)
      : outcomes.filter((o) => {
        if (o.kind === 'charge') return false;
        if (!o.eventAt || !routeDay) return true;
        const eventAt = new Date(o.eventAt);
        const eventDay = toHermosilloDateString(eventAt);
        let inWindow = eventDay === routeDay;
        if (windowCtx) {
          const end = windowCtx.nextDispatchAt.get(routeWindowKey('shipment', o.shipmentId));
          inWindow = eventDay >= routeDay && (!end || eventAt < end);
        }
        if (!inWindow) {
          this.logger.log(
            `⏭️ [RouteClosure] ${o.trackingNumber}: evento FedEx ${o.eventAt} fuera de ${windowCtx ? 'la ventana' : 'el día'} de la ruta (${routeDay}); no cobra en este cierre.`,
          );
        }
        return inWindow;
      });
    const cost = dispatch.subsidiary?.fedexCostPackage ?? 0;
    const incomeRepo = this.dataSource.getRepository(Income);
    let incomeCreated = 0;
    let incomeSuperseded = 0;

    for (const o of shipmentOutcomes) {
      try {
        // DEX08 solo cobra con 3 días distintos con 08 en la misma semana: se leen TODOS los
        // 08 guardados de la guía (ya incluye los que acaba de persistir la reconciliación).
        const dex08Dates = canonicalFedexExceptionCode(o.exceptionCode) === '08' ? await this.loadDex08Dates(o.shipmentId) : [];
        const decision = noVanIncomeDecision(this.buildOutcomeForIncome(o, dex08Dates));
        if (!decision) continue;

        const instant = o.eventAt
          ? new Date(o.eventAt)
          : (dispatch.routeDate ?? dispatch.createdAt ?? new Date());
        const deliveryDay = toHermosilloDateString(instant);
        // Con evento FedEx se guarda su hora EXACTA (igual que el cron y el motor nuevo); solo
        // sin evento se ancla al inicio del día de la ruta (07:00Z = 00:00 Hermosillo).
        const incomeDate = o.eventAt ? instant : hermosilloDayStartFromInstant(instant);

        // El ingreso le pertenece al SHIPMENT, no a la guía: un consolidado nuevo es un flujo nuevo
        // y lo que cobró (o anuló) un registro anterior de la misma guía no cuenta aquí (caso
        // 878249671370, ruta 604005759064). Solo filas VIVAS.
        // + lo que OTRO registro de la misma pieza ya cobró después del alta de éste en la MISMA
        // semana del evento (la guía volvió a entrar en otro consolidado y el cron le cobró el
        // evento al viejo: caso 383894126080). Misma ventana semanal que el cron: un DEX de otra
        // semana en el otro registro no bloquea un cobro legítimo de esta.
        const week = weekRange(incomeDate);
        const existingRows = [
          ...(await incomeRepo.find({ where: shipmentIncomeWhere(o.shipmentId, o.trackingNumber, { sourceType: IncomeSourceType.SHIPMENT }) })),
          ...(await siblingIncomesSinceCreated(this.dataSource.manager, o.shipmentId, o.trackingNumber, { from: week.start, to: week.end })),
        ];
        const dexRows = existingRows
          .filter((r) => r.incomeType === IncomeStatus.NO_ENTREGADO)
          .map((r) => ({ id: r.id, day: toHermosilloDateString(r.date) }));
        const existing: ExistingShipmentIncome = {
          entregado: existingRows.some((r) => r.incomeType === IncomeStatus.ENTREGADO),
          // Para el supersede (ENTREGADO gana) se prefiere el DEX del mismo día del evento.
          dex: dexRows.find((d) => d.day === deliveryDay) ?? dexRows[0],
          // Solo con evento FedEx real: sin él el día es el de la ruta y podría caer en otra semana
          // que el DEX ya cobrado del MISMO evento (doble cobro). Ahí cualquier DEX bloquea, como antes.
          dexDays: o.eventAt ? dexRows.map((d) => d.day) : undefined,
        };

        const action = reconcileShipmentIncomeAction({ decision, deliveryDay, existing });
        if (action.type === 'none') continue;

        if (cost <= 0) {
          this.logger.error(
            `❌ FINANCE_ERROR: La sucursal "${dispatch.subsidiary?.name ?? dispatch.subsidiary?.id}" tiene fedexCostPackage=0; ` +
            `el ingreso de la guía ${o.trackingNumber} se registró en $0. Revisa la configuración de costo FedEx.`,
          );
        }

        if (action.type === 'create') {
          await incomeRepo.save(
            incomeRepo.create({
              trackingNumber: o.trackingNumber,
              subsidiary: dispatch.subsidiary,
              shipmentType: ShipmentType.FEDEX,
              cost,
              incomeType: action.incomeType,
              nonDeliveryStatus: action.nonDeliveryStatus,
              isGrouped: false,
              sourceType: IncomeSourceType.SHIPMENT,
              shipment: { id: o.shipmentId } as Shipment,
              date: incomeDate,
              createdById: userId ?? null,
            }),
          );
          incomeCreated++;
        } else if (action.type === 'supersede') {
          await incomeRepo.update(action.incomeId, {
            incomeType: IncomeStatus.ENTREGADO,
            nonDeliveryStatus: null,
            date: incomeDate,
          });
          incomeSuperseded++;
        }
      } catch (err: any) {
        this.logger.warn(`⚠️ [RouteClosure] No se pudo reconciliar el ingreso de ${o.trackingNumber}: ${err?.message}`);
      }
    }

    this.logger.log(
      `💰 [RouteClosure] Ingresos reconciliados en ${dispatch.id}: ${incomeCreated} creados, ${incomeSuperseded} reemplazados.`,
    );
    return { incomeCreated, incomeSuperseded };
  }

  async create(createRouteclosureDto: CreateRouteclosureDto, userId?: string) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const { savedClosure, packageDispatch } = await this.createWithManager(queryRunner.manager, createRouteclosureDto, userId);

      // 6. Finalizar transacción
      await queryRunner.commitTransaction();
      this.logger.log(`✅ [RouteClosure] Cierre de ruta completado con éxito: ${savedClosure.id}`);
      // Km vivo del vehículo con el km final (no bloquea el cierre si falla).
      await this.vehicleKms?.bumpFromDispatch(packageDispatch.id, createRouteclosureDto.actualKms, 'closure');

      return savedClosure;

    } catch (error) {
      await queryRunner.rollbackTransaction();
      // Validaciones (guía que cambió mientras se cerraba, etc.): el mensaje ya está en llano.
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`🔴 [RouteClosure] Error crítico procesando el cierre: ${error.message}`, error.stack);
      throw new InternalServerErrorException(`Error al procesar el cierre: ${error.message}`);
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Cierre agrupado: las rutas de un chofer del mismo día se cierran en UNA sola
   * transacción (si algo falla, no se cierra ninguna). Por dentro queda un cierre por
   * ruta con el mismo `closureGroupId`; ingresos, reportes e historial siguen por ruta.
   */
  async createGroup(dispatchIds: string[], input: GroupClosureInput, userId?: string) {
    const ids = Array.from(new Set((dispatchIds ?? []).filter(Boolean)));
    const infos: (GroupDispatchInfo & { createdAt: Date })[] = ids.length
      ? await this.dataSource.query(
          `SELECT pd.id, pd.subsidiaryId, DATE_FORMAT(pd.routeDate, '%Y-%m-%d') AS routeDate, pd.status, pd.createdAt,
                  GROUP_CONCAT(pdd.driverId) AS drivers
             FROM package_dispatch pd LEFT JOIN package_dispatch_drivers pdd ON pdd.dispatchId = pd.id
            WHERE pd.id IN (?) GROUP BY pd.id`,
          [ids],
        ).then((rows: any[]) => rows.map((r) => ({ ...r, driverIds: String(r.drivers ?? '').split(',').filter(Boolean) })))
      : [];
    const problem = groupClosureProblem(infos, ids);
    if (problem) throw new BadRequestException(problem);

    // Primera ruta del día = la que salió primero (recolecciones/No VAN); última = km final.
    const ordered = [...infos].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()).map((d) => d.id);
    const rows: { dispatchId: string; shipmentId: string | null; chargeShipmentId: string | null }[] = await this.dataSource.query(
      // Orden por addedAt: si una guía salió en dos rutas del grupo, gana la más reciente.
      'SELECT dispatchId, shipmentId, chargeShipmentId FROM package_dispatch_history WHERE dispatchId IN (?) ORDER BY addedAt',
      [ordered],
    );
    const membership = new Map<string, string>();
    for (const r of rows) membership.set((r.shipmentId ?? r.chargeShipmentId) as string, r.dispatchId);

    let parts: ReturnType<typeof splitGroupClosure>;
    try {
      parts = splitGroupClosure(input, ordered, membership);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }

    const groupId = randomUUID();
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const closures: RouteClosure[] = [];
      for (const part of parts) {
        const { savedClosure } = await this.createWithManager(queryRunner.manager, part.dto, userId, groupId);
        closures.push(savedClosure);
      }
      await queryRunner.commitTransaction();
      this.logger.log(`✅ [RouteClosure] Cierre agrupado ${groupId}: ${closures.length} rutas.`);
      const last = parts[parts.length - 1];
      await this.vehicleKms?.bumpFromDispatch(last.dispatchId, last.dto.actualKms, 'closure');
      return { closureGroupId: groupId, closures: closures.map((c, i) => ({ id: c.id, dispatchId: parts[i].dispatchId })) };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`🔴 [RouteClosure] Error en cierre agrupado: ${error.message}`, error.stack);
      throw new InternalServerErrorException(`No se cerró ninguna ruta: ${error.message}`);
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Rutas abiertas que se pueden cerrar juntas: por sucursal, agrupadas por día de
   * ruta + chofer, solo grupos de 2 o más. Con `from`/`to` (la semana de la pantalla) solo
   * regresa los grupos de esos días de ruta.
   */
  async findGroupCandidates(subsidiaryId: string, from?: string, to?: string) {
    const range = from && to ? resolveDayRange(from, to) : null;
    const rows: any[] = await this.dataSource.query(
      `SELECT pd.id, pd.trackingNumber AS folio, DATE_FORMAT(pd.routeDate, '%Y-%m-%d') AS routeDate, pd.createdAt,
              d.id AS driverId, d.name AS driverName,
              (SELECT GROUP_CONCAT(r.name SEPARATOR ', ') FROM package_dispatch_routes pr JOIN route r ON r.id = pr.routeId WHERE pr.dispatchId = pd.id) AS routeNames,
              (SELECT COUNT(*) FROM package_dispatch_history h WHERE h.dispatchId = pd.id) AS packages
         FROM package_dispatch pd
         JOIN package_dispatch_drivers pdd ON pdd.dispatchId = pd.id
         JOIN driver d ON d.id = pdd.driverId
        WHERE pd.subsidiaryId = ? AND pd.active = 1 AND pd.status NOT IN ('Completada', 'Cancelada') AND pd.routeDate IS NOT NULL
          ${range ? 'AND pd.routeDate BETWEEN ? AND ?' : ''}
        ORDER BY pd.routeDate DESC, d.name, pd.createdAt`,
      range ? [subsidiaryId, range.fromDay, range.toDay] : [subsidiaryId],
    );
    const groups = new Map<string, any>();
    for (const r of rows) {
      const key = `${r.routeDate}|${r.driverId}`;
      if (!groups.has(key)) groups.set(key, { key, routeDate: r.routeDate, driverId: r.driverId, driverName: r.driverName, dispatches: [] });
      groups.get(key).dispatches.push({ id: r.id, folio: r.folio, routeNames: r.routeNames ?? '', createdAt: r.createdAt, packages: Number(r.packages) || 0 });
    }
    return [...groups.values()].filter((g) => g.dispatches.length > 1);
  }

  /**
   * Cierre de UNA salida dentro de la transacción del llamador (cierre normal o agrupado).
   * `closureGroupId` marca los cierres hechos juntos (mismo chofer, mismo día).
   */
  private async createWithManager(
    manager: EntityManager,
    createRouteclosureDto: CreateRouteclosureDto,
    userId?: string,
    closureGroupId: string | null = null,
  ): Promise<{ savedClosure: RouteClosure; packageDispatch: PackageDispatch }> {
    this.logger.log('🟡 [RouteClosure] Iniciando proceso de cierre de ruta...');

    // 1. Validar el Despacho
    const manualStatusChanges = createRouteclosureDto.manualStatusChanges ?? [];
    const packageDispatch = await manager.findOne(PackageDispatch, {
      where: { id: createRouteclosureDto.packageDispatch.id },
      relations: manualStatusChanges.length ? ['subsidiary', 'drivers'] : ['subsidiary'],
    });

    if (!packageDispatch) {
      throw new BadRequestException(`El despacho con ID ${createRouteclosureDto.packageDispatch.id} no existe.`);
    }

    // 2. Actualizar estado del Despacho
    packageDispatch.status = DispatchStatus.COMPLETADA;
    packageDispatch.closedAt = new Date();
    await manager.save(PackageDispatch, packageDispatch);

    // 3. Preparar datos para RouteClosure
    const trackingNumbers = createRouteclosureDto.collections.map(item => 
      typeof item === 'string' ? item : (item as any).trackingNumber
    );

    // Filtramos los arreglos usando la propiedad isCharge para evitar errores de FK
    // 1. Filtramos los POD: Solo dejamos lo que NO es Charge y NO es No VAN
    const validPodShipments = createRouteclosureDto.podPackages
      .filter(pkg => {
        const isCharge = (pkg as any).isCharge;
        const isNoVan = typeof (pkg as any).id === 'string' && (pkg as any).id.startsWith('novan-');
        // SOLO permitimos los que existen en la tabla 'shipment'
        return !isCharge && !isNoVan;
      })
      .map(pkg => ({ id: typeof pkg === 'string' ? pkg : (pkg as any).id }));

    const validReturnedShipments = createRouteclosureDto.returnedPackages
      .filter(pkg => {
        const isCharge = (pkg as any).isCharge;
        const isNoVan = typeof (pkg as any).id === 'string' && (pkg as any).id.startsWith('novan-');
        return !isCharge && !isNoVan;
      })
      .map(pkg => ({ id: typeof pkg === 'string' ? pkg : (pkg as any).id }));

    const newRouteClosure = manager.create(RouteClosure, {
      ...createRouteclosureDto,
      podPackages: validPodShipments,
      returnedPackages: validReturnedShipments,
      collections: trackingNumbers,
      subsidiary: packageDispatch.subsidiary,
      createdById: userId ?? null,
      preClosureGeneratedAt: createRouteclosureDto.preClosureGeneratedAt
        ? new Date(createRouteclosureDto.preClosureGeneratedAt)
        : null,
      closureGroupId,
    });

    const savedClosure = await manager.save(RouteClosure, newRouteClosure);

    // El ingreso del cierre (DHL, recolecciones y No VAN) pertenece al DÍA DE LA RUTA,
    // ahora fijado explícitamente al crear la salida a ruta (packageDispatch.routeDate).
    // Fallback a createdAt para rutas viejas sin la prop; last-resort hoy. Anclamos al
    // inicio de día Hermosillo (07:00Z) para caer en el bucket correcto del dashboard.
    const routeIncomeDate = hermosilloDayStartFromInstant(
      packageDispatch.routeDate ?? packageDispatch.createdAt ?? new Date(),
    );

    // Pre-resolución FedEx de los No VAN: solo si la ruta NO es 31.5 (si es 31.5 no cobran).
    // Las llamadas FedEx son de solo lectura, acotadas al # de No VAN de la ruta. Si FedEx
    // falla, el outcome sale resolved=false y esa guía simplemente no cobra (el cierre no
    // se rompe). Se resuelve aquí, antes de generar los ingresos.
    const noVanInputs = (createRouteclosureDto.noVanPackages ?? []).map(pkg =>
      typeof pkg === 'string' ? { trackingNumber: pkg } : pkg,
    );
    let noVanOutcomes: NoVanFedexOutcome[] = [];
    if (!packageDispatch.is315 && noVanInputs.length > 0) {
      noVanOutcomes = await Promise.all(
        noVanInputs.map(n => this.resolveNoVanOutcome(n.trackingNumber)),
      );
    }

    // =====================================================================
    // 🛡️ GUARDAR PAQUETES NO VAN (ShipmentNotInFiles)
    // =====================================================================
    if (createRouteclosureDto.noVanPackages && createRouteclosureDto.noVanPackages.length > 0) {
      this.logger.log(`🟡 [RouteClosure] Registrando ${createRouteclosureDto.noVanPackages.length} paquetes No VAN...`);
      
      const noVanEntities = createRouteclosureDto.noVanPackages.map(pkg => {
        // Extraemos el tracking independientemente de si pkg viene como objeto o string (por seguridad)
        const tNumber = typeof pkg === 'string' ? pkg : (pkg as any).trackingNumber;

        return manager.create(ShipmentNotInFiles, {
          trackingNumber: tNumber,
          subsidiary: packageDispatch.subsidiary,
          subsidiaryId: packageDispatch.subsidiary.id,
          dispatchId: packageDispatch.id,
          routeClosureId: savedClosure.id,
        });
      });

      await manager.save(ShipmentNotInFiles, noVanEntities);
      this.logger.log(`🟢 [RouteClosure] ${noVanEntities.length} registros insertados en shipment_not_in_files.`);

      // Ingreso de No VAN — espejo del patrón DHL: se guarda SIEMPRE el costo completo +
      // código; qué CUENTA lo decide charge_rule en lectura. Solo si la ruta NO es 31.5.
      if (packageDispatch.is315) {
        this.logger.log('🟡 [RouteClosure] Ruta 31.5: los No VAN NO generan ingreso.');
      } else {
        const noVanCost = packageDispatch.subsidiary?.fedexCostPackage ?? 0;
        const noVanIncomes = [];
        for (const outcome of noVanOutcomes) {
          // Decisión pura (probada en novan-income.util.spec): null ⇒ no se genera ingreso
          // (sin validación FedEx, o en tránsito sin entregar ni DEX).
          const decision = noVanIncomeDecision(outcome);
          if (!decision) {
            if (!outcome.resolved) {
              this.logger.warn(`⚠️ [RouteClosure] No VAN ${outcome.trackingNumber} sin estatus FedEx; no se cobra.`);
            }
            continue;
          }

          const existingIncome = await manager.findOne(Income, {
            where: {
              trackingNumber: outcome.trackingNumber,
              sourceType: IncomeSourceType.SHIPMENT,
              active: true,
            },
          });
          if (existingIncome) {
            this.logger.warn(`⚠️ [RouteClosure] Ya existe ingreso (shipment) para No VAN ${outcome.trackingNumber}. Omitiendo.`);
            continue;
          }

          // Alerta de configuración: si debe cobrar pero la sucursal tiene costo 0,
          // el ingreso se registra en $0 (consistente con el FINANCE_ERROR de DHL/FedEx).
          if (noVanCost <= 0) {
            this.logger.error(
              `❌ FINANCE_ERROR: La sucursal "${packageDispatch.subsidiary?.name ?? packageDispatch.subsidiary?.id}" tiene fedexCostPackage=0; ` +
              `el ingreso No VAN de la guía ${outcome.trackingNumber} se registró en $0. Revisa la configuración de costo FedEx.`,
            );
          }

          noVanIncomes.push(manager.create(Income, {
            trackingNumber: outcome.trackingNumber,
            subsidiary: packageDispatch.subsidiary,
            shipmentType: ShipmentType.FEDEX,
            cost: noVanCost,
            incomeType: decision.incomeType,
            nonDeliveryStatus: decision.nonDeliveryStatus,
            isGrouped: false,
            sourceType: IncomeSourceType.SHIPMENT,
            date: routeIncomeDate, // día de la RUTA, no del cierre
            createdById: userId ?? null,
          }));
        }

        if (noVanIncomes.length > 0) {
          await manager.save(Income, noVanIncomes);
          this.logger.log(`🟢 [RouteClosure] Se crearon ${noVanIncomes.length} ingresos de No VAN.`);
        }
      }
    }

    // 4. Crear registros independientes en la tabla 'Collection' + su INGRESO.
    if (trackingNumbers.length > 0) {
      const now = new Date();
      const utcDate = fromZonedTime(now, 'America/Hermosillo');

      // Guard de duplicados (defensa en profundidad, espejo de `saveCollectionsWithManager`):
      // si un input sucio del cierre se reenvía (p. ej. el escáner del front no limpió su
      // buffer persistido), no insertamos filas `Collection` repetidas por `trackingNumber`.
      const existing = await manager.find(Collection, {
        where: { trackingNumber: In(trackingNumbers) },
        select: ['trackingNumber'],
      });
      const existingTrackings = new Set(existing.map(c => c.trackingNumber));
      const newTrackings = [...new Set(trackingNumbers)].filter(tn => !existingTrackings.has(tn));
      const skipped = trackingNumbers.length - newTrackings.length;
      if (skipped > 0) {
        this.logger.warn(`⚠️ [RouteClosure] Se omitieron ${skipped} recolección(es) ya existentes por trackingNumber.`);
      }

      const collectionsToInsert = newTrackings.map(tn => {
        return manager.create(Collection, {
          trackingNumber: tn,
          subsidiary: packageDispatch.subsidiary,
          status: 'COLECTADO_EN_CIERRE',
          isPickUp: true,
          createdAt: utcDate,
          createdById: userId ?? null,
        });
      });

      const savedCollections = await manager.save(Collection, collectionsToInsert);
      this.logger.log(`🟢 [RouteClosure] Se insertaron ${savedCollections.length} registros en la tabla Collection.`);

      // 4.1 Ingreso por recolección — MISMA REGLA que el flujo directo
      // (collections.service): sourceType=collection, costo = fedexCostPackage de la
      // sucursal. Antes las recolecciones del cierre NO generaban ingreso (solo se
      // insertaba la Collection), por eso no aparecían en finanzas › ingresos. Se ancla
      // al DÍA DE LA RUTA (routeIncomeDate) igual que el ingreso DHL. Guard por
      // (trackingNumber, sourceType=collection) para no duplicar si la guía ya tenía
      // ingreso de recolección.
      //
      // REGLA 31.5: si la ruta es `is315`, las recolecciones se SIGUEN registrando
      // (arriba) pero NO generan ingreso — espejo del criterio de los No VAN, donde la
      // ruta 31.5 tampoco cobra. Fuera de 31.5 el cobro es el de siempre.
      if (packageDispatch.is315) {
        this.logger.log('🟡 [RouteClosure] Ruta 31.5: las recolecciones NO generan ingreso.');
      } else {
        const collectionCost = packageDispatch.subsidiary?.fedexCostPackage ?? 0;

        // Alerta de configuración: si la sucursal tiene costo 0, los ingresos de
        // recolección se registran en $0 (consistente con el FINANCE_ERROR de DHL/FedEx).
        if (collectionCost <= 0) {
          this.logger.error(
            `❌ FINANCE_ERROR: La sucursal "${packageDispatch.subsidiary?.name ?? packageDispatch.subsidiary?.id}" tiene fedexCostPackage=0; ` +
            `los ingresos de recolección del cierre se registraron en $0. Revisa la configuración de costo FedEx.`,
          );
        }

        const collectionIncomes = [];
        for (const collection of savedCollections) {
          const existingIncome = await manager.findOne(Income, {
            where: {
              trackingNumber: collection.trackingNumber,
              sourceType: IncomeSourceType.COLLECTION,
              active: true,
            },
          });

          if (existingIncome) {
            this.logger.warn(`⚠️ [RouteClosure] Ya existe ingreso de recolección para ${collection.trackingNumber}. Omitiendo cobro.`);
            continue;
          }

          collectionIncomes.push(manager.create(Income, {
            trackingNumber: collection.trackingNumber,
            subsidiary: packageDispatch.subsidiary,
            shipmentType: ShipmentType.FEDEX,
            cost: collectionCost,
            incomeType: IncomeStatus.ENTREGADO,
            isGrouped: false,
            sourceType: IncomeSourceType.COLLECTION,
            collection: { id: collection.id },
            date: routeIncomeDate, // día de la RUTA, no del cierre
            createdById: userId ?? null,
          }));
        }

        if (collectionIncomes.length > 0) {
          await manager.save(Income, collectionIncomes);
          this.logger.log(`🟢 [RouteClosure] Se crearon ${collectionIncomes.length} ingresos de recolección.`);
        }
      }
    }

    // ==========================================
    // 5. PROCESAR PAQUETES DHL (Cobros y Estatus)
    // ==========================================
    this.logger.log('🟡 [RouteClosure] Evaluando paquetes DHL para actualización e ingresos...');

    // `code` = código propio de DHL (OK/NH/BA/RD/CM). `isCharge` = la pieza es un
    // ChargeShipment (carga), NO significa "cobrar". `isDelivered` = de qué lista vino
    // (pod = entregado), se usa como RESPALDO seguro si el frontend aún no manda `code`:
    // pod sin código → OK; returned sin código → no entregado, sin cobro (nunca "todos OK").
    const packagesToProcess = [
      ...createRouteclosureDto.podPackages.map(pkg => ({
        id: typeof pkg === 'string' ? pkg : (pkg as any).id,
        code: (pkg as any).code as DhlStatusType | undefined,
        isCharge: (pkg as any).isCharge,
        isDelivered: true,
      })),
      ...createRouteclosureDto.returnedPackages.map(pkg => ({
        id: typeof pkg === 'string' ? pkg : (pkg as any).id,
        code: (pkg as any).code as DhlStatusType | undefined,
        isCharge: (pkg as any).isCharge,
        isDelivered: false,
      }))
    ];

    let processedDhlCount = 0;

    for (const item of packagesToProcess) {
      if (!item.id) continue;

      let pPackage = null;

      if (item.isCharge) {
        pPackage = await manager.findOne(ChargeShipment, {
          where: { id: item.id },
          relations: ['subsidiary']
        });
      } else {
        pPackage = await manager.findOne(Shipment, {
          where: { id: item.id },
          relations: ['subsidiary']
        });
      }

      if (pPackage && pPackage.shipmentType === ShipmentType.DHL) {
        processedDhlCount++;

        // Traductor DHL → capa canónica interna. Respaldo si no viene `code`:
        // pod → OK; returned → no entregado (sin código).
        const dhlCode = item.code ?? (item.isDelivered ? DhlStatusType.OK : null);
        const { internalStatus } = dhlCode
          ? mapDhlCodeToInternal(dhlCode)
          : { internalStatus: ShipmentStatusType.NO_ENTREGADO };
        const isDeliveredDhl = internalStatus === ShipmentStatusType.ENTREGADO;

        // REGLA DE NEGOCIO: las CARGAS (ChargeShipment) NO generan ingreso por paquete.
        // El ingreso solo se crea para envíos (Shipment). Las cargas solo actualizan
        // su estatus/historial más abajo.
        if (!item.isCharge) {
          const existingIncome = await manager.findOne(Income, {
            where: shipmentIncomeWhere(pPackage.id, pPackage.trackingNumber, { sourceType: IncomeSourceType.SHIPMENT }),
          });

          if (existingIncome) {
            this.logger.warn(`⚠️ [RouteClosure] El ingreso para el tracking DHL ${pPackage.trackingNumber} ya existe. Omitiendo cobro.`);
          } else {
            // CONSISTENTE CON FEDEX: se guarda SIEMPRE el costo completo (con código);
            // qué CUENTA como ingreso lo decide `charge_rule` en lectura (isCountableIncome
            // / espejo SQL en kpi.service). Así se puede prender el cobro de un no-entregado
            // DHL desde Configuración sin tocar código. `nonDeliveryStatus` guarda el CÓDIGO
            // DHL (RD/NH/BA/CM), alfabético → nunca choca con los DEX numéricos de FedEx.
            // Sin código (returned sin `code`) → costo 0 (no facturable, no hay regla que aplicar).
            const calculatedCost = dhlCode ? (pPackage.subsidiary?.dhlCostPackage ?? 0) : 0;

            // Alerta de configuración: si el paquete DEBERÍA cobrar (tiene código DHL)
            // pero la sucursal tiene costo 0, se genera un ingreso en $0 silencioso.
            // Consistente con el FINANCE_ERROR del flujo FedEx (shipments.service).
            if (dhlCode && calculatedCost <= 0) {
              this.logger.error(
                `❌ FINANCE_ERROR: La sucursal "${pPackage.subsidiary?.name ?? pPackage.subsidiary?.id}" tiene dhlCostPackage=0; ` +
                `el ingreso DHL de la guía ${pPackage.trackingNumber} se registró en $0. Revisa la configuración de costo DHL.`,
              );
            }

            const newIncome = manager.create(Income, {
              trackingNumber: pPackage.trackingNumber,
              subsidiary: pPackage.subsidiary,
              shipmentType: pPackage.shipmentType,
              cost: calculatedCost,
              incomeType: isDeliveredDhl ? IncomeStatus.ENTREGADO : IncomeStatus.NO_ENTREGADO,
              nonDeliveryStatus: isDeliveredDhl ? null : dhlCode,
              isGrouped: false,
              sourceType: IncomeSourceType.SHIPMENT,
              shipment: pPackage as Shipment,
              date: routeIncomeDate, // día de la RUTA, no del cierre
              createdById: userId ?? null,
            });

            await manager.save(Income, newIncome);
          }
        }

        // Historial: fila shipment_status con el código DHL en `exceptionCode` (trazabilidad).
        const history = new ShipmentStatus();
        history.status = internalStatus;
        history.exceptionCode = dhlCode ?? '';
        history.timestamp = new Date();
        if (item.isCharge) history.chargeShipment = pPackage as ChargeShipment;
        else history.shipment = pPackage as Shipment;
        await manager.save(ShipmentStatus, history);

        // Estatus canónico interno en la entidad (agnóstico al carrier).
        if (item.isCharge) {
          await manager.update(ChargeShipment, { id: item.id }, { status: internalStatus });
        } else {
          await manager.update(Shipment, { id: item.id }, { status: internalStatus });
        }
      }
    }

    this.logger.log(`🟢 [RouteClosure] Se procesaron ${processedDhlCount} paquetes de DHL.`);

    // Cierre con pre-cierre: estatus corregidos a mano contra lo que entregó el chofer
    // (estatus + historial + auditoría + ingreso), en esta misma transacción.
    if (manualStatusChanges.length > 0) {
      const user = userId
        ? await manager.findOne(User, { where: { id: userId }, select: ['id', 'name', 'lastName'] })
        : null;
      const manualResult = await applyManualChanges(manager, this.auditService, {
        dispatchId: packageDispatch.id,
        is315: !!packageDispatch.is315,
        subsidiary: { id: packageDispatch.subsidiary?.id, fedexCostPackage: packageDispatch.subsidiary?.fedexCostPackage },
        routeClosureId: savedClosure.id,
        userId: userId ?? null,
        userName: [user?.name, user?.lastName].filter(Boolean).join(' ') || 'usuario sin nombre',
        folio: packageDispatch.trackingNumber ?? null,
        routeDay: toHermosilloDateString(routeIncomeDate),
        driverNames: (packageDispatch.drivers ?? []).map((d) => d.name).join(', '),
        routeIncomeDate,
        now: new Date(),
      }, manualStatusChanges);
      this.logger.log(`🟢 [RouteClosure] Cambios manuales aplicados: ${JSON.stringify(manualResult)}`);
    }

    // Estatus con el que la pantalla de cierre clasificó cada guía FedEx (el del día de la ruta,
    // que puede no ser el vivo); DHL trae `code` y su estatus ya quedó escrito arriba.
    const closedAs = new Map<string, string>();
    for (const pkg of [...createRouteclosureDto.podPackages, ...createRouteclosureDto.returnedPackages] as any[]) {
      if (pkg?.id && typeof pkg.status === 'string' && !pkg.code) closedAs.set(`${pkg.isCharge ? 'c' : 's'}:${pkg.id}`, pkg.status);
    }
    // La foto es informativa: si falla (p. ej. la migración 119 aún no corre en ese servidor)
    // NO debe tumbar el cierre. En MySQL un error de una sentencia no aborta la transacción;
    // "Ver salida" reconstruye el "Al cerrar" del historial cuando no hay foto.
    try {
      await this.saveClosureSnapshot(manager, savedClosure.id, packageDispatch.id, closedAs);
    } catch (e: any) {
      this.logger.warn(`⚠️ [RouteClosure] No se guardó la foto del cierre ${savedClosure.id}: ${e?.message}`);
    }

    return { savedClosure, packageDispatch };
  }

  /**
   * Foto del cierre (mig 119): estatus y último código de cada guía/carga de la salida tal
   * como quedaron al terminar este cierre (ya con DHL y cambios manuales aplicados). "Ver salida"
   * la muestra en "Al cerrar" y no cambia aunque la guía se corrija después.
   */
  private async saveClosureSnapshot(
    manager: EntityManager,
    routeClosureId: string,
    dispatchId: string,
    closedAs: Map<string, string>,
  ) {
    const rows: any[] = await manager.query(
      `SELECT h.shipmentId, h.chargeShipmentId,
              COALESCE(s.trackingNumber, c.trackingNumber) trackingNumber, COALESCE(s.status, c.status) status,
              CASE WHEN h.shipmentId IS NOT NULL
                THEN (SELECT NULLIF(ss.exceptionCode, '') FROM shipment_status ss WHERE ss.shipmentId = h.shipmentId ORDER BY ss.timestamp DESC, ss.createdAt DESC LIMIT 1)
                ELSE (SELECT NULLIF(ss.exceptionCode, '') FROM shipment_status ss WHERE ss.chargeShipmentId = h.chargeShipmentId ORDER BY ss.timestamp DESC, ss.createdAt DESC LIMIT 1)
              END exceptionCode
         FROM (SELECT shipmentId, chargeShipmentId FROM package_dispatch_history
                WHERE dispatchId = ? GROUP BY shipmentId, chargeShipmentId) h
         LEFT JOIN shipment s ON s.id = h.shipmentId
         LEFT JOIN charge_shipment c ON c.id = h.chargeShipmentId
        WHERE COALESCE(s.id, c.id) IS NOT NULL`,
      [dispatchId],
    );
    if (!rows.length) return;
    await manager.insert(
      RouteClosureSnapshotRow,
      rows.map((r) => ({
        routeClosureId,
        dispatchId,
        shipmentId: r.shipmentId ?? null,
        chargeShipmentId: r.chargeShipmentId ?? null,
        trackingNumber: r.trackingNumber,
        status: closedAs.get(r.shipmentId ? `s:${r.shipmentId}` : `c:${r.chargeShipmentId}`) ?? r.status,
        exceptionCode: r.exceptionCode ?? null,
      })),
    );
  }

  async findAll(subsidiaryId: string) {
    return await this.routeClouseRepository.find({
      where: {
        subsidiary: {
          id: subsidiaryId
        }
      }
    });
  }

  async findOne(id: string) {
    return await this.routeClouseRepository.findOne({
      where: {
        id
      }
    });
  }

  async validateTrackingNumbersForClosure(
    validateTrackingForClosure: ValidateTrackingsForClosureDto
  ) {
    const validatedPackages: ValidatedPackageDispatchDto[] = [];
    const podPackages: ValidatedPackageDispatchDto[] = [];

    const packageDispatch = await this.packageDispatchRepository.findOne({
      where: { id: validateTrackingForClosure.packageDispatchId },
      relations: [
        'shipments', 
        'shipments.statusHistory', 
        'shipments.payment',
        'chargeShipments', 
        'chargeShipments.statusHistory',
        'chargeShipments.payment'
      ],
    });

    // Primero validamos los trackings enviados
    for (const tracking of validateTrackingForClosure.trackingNumbers) {
      let isValid = true;
      let reason = '';
      let lastHistory: ShipmentStatus;

      const foundTracking = packageDispatch.shipments.find(
        (s) => s.trackingNumber === tracking
      );

      if (!foundTracking) {
        isValid = false;
        reason = 'no encontró el número de guía en la salida a ruta';
      } else if (foundTracking.status === ShipmentStatusType.ENTREGADO) {
        isValid = false;
        reason = 'el número de guía ya fue entregado';
      } else if (foundTracking.status === ShipmentStatusType.NO_ENTREGADO) {
        const orderedHistory = foundTracking.statusHistory.sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        );
        lastHistory = orderedHistory[0];

        const hasValidDex =
          lastHistory &&
          lastHistory.status === ShipmentStatusType.NO_ENTREGADO &&
          ['03', '07', '08'].includes(lastHistory.exceptionCode);

        if (!hasValidDex) {
          isValid = false;
          reason = 'el paquete no tiene un DEX válido en su última historia (03, 07 o 08)';
        }
      }

      validatedPackages.push({
        id: foundTracking?.id,
        trackingNumber: foundTracking?.trackingNumber ?? tracking,
        jd: (foundTracking as any)?.dhlUniqueId || undefined,
        commitDateTime: foundTracking?.commitDateTime,
        consNumber: foundTracking?.consNumber,
        isHighValue: foundTracking?.isHighValue,
        priority: foundTracking?.priority,
        recipientAddress: foundTracking?.recipientAddress,
        recipientCity: foundTracking?.recipientCity,
        recipientName: foundTracking?.recipientName,
        recipientPhone: foundTracking?.recipientPhone,
        recipientZip: foundTracking?.recipientZip,
        shipmentType: foundTracking?.shipmentType,
        subsidiary: foundTracking?.subsidiary,
        status: foundTracking?.status,
        isValid,
        reason,
        payment: foundTracking?.payment,
        lastHistory,
      });
    }

    // Ahora agregamos a podPackages los que NO fueron enviados pero ya están entregados.
    // Recorremos ENVÍOS **y CARGAS** (antes solo shipments) para que los ENTREGADOS se
    // cuenten completos aún cuando sean DHL o cargas. Es agnóstico al carrier.
    const userTrackingsSet = new Set(validateTrackingForClosure.trackingNumbers);
    const deliveredCandidates: any[] = [
      ...(packageDispatch.shipments ?? []),
      ...((packageDispatch as any).chargeShipments ?? []),
    ];

    for (const s of deliveredCandidates) {
      if (!userTrackingsSet.has(s.trackingNumber) && s.status === ShipmentStatusType.ENTREGADO) {
        podPackages.push({
          id: s.id,
          trackingNumber: s.trackingNumber,
          jd: s.dhlUniqueId || undefined,
          commitDateTime: s.commitDateTime,
          receivedAt: (s as any).receivedAt ?? null,
          consNumber: s.consNumber,
          isHighValue: s.isHighValue,
          priority: s.priority,
          recipientAddress: s.recipientAddress,
          recipientCity: s.recipientCity,
          recipientName: s.recipientName,
          recipientPhone: s.recipientPhone,
          recipientZip: s.recipientZip,
          shipmentType: s.shipmentType,
          subsidiary: s.subsidiary,
          status: s.status,
          isValid: true,
          reason: 'Paquete ya entregado',
          payment: s.payment,
        });
      }
    }

    return { validatedPackages, podPackages };
  }

  async validateTrackingNumbersNoVan(noVanTrackingNumbers: string[]) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();

    try {
      return await Promise.all(
        noVanTrackingNumbers.map(async (tn) => {
          // 1. Obtener el mejor estatus de FedEx con arbitraje Header vs Scans
          const fedexStatus = await this.getBestFedexStatus(tn);
          
          // 2. Buscar en BD local para metadata (isCharge)
          const dbInfo = await this.findPackageInLocalDB(queryRunner, tn);

          const isValid = !!fedexStatus || !!dbInfo;

          // 3. Normalización de estatus (Traducción a "entregado")
          let rawStatus = (fedexStatus || dbInfo?.status || 'NOT_FOUND').toLowerCase();
          
          if (rawStatus.includes('delivered') || rawStatus.includes('delivery')) {
            rawStatus = 'Entregado';
          }

          return {
            trackingNumber: tn,
            isValid,
            status: rawStatus,
            isCharge: dbInfo?.isCharge || false,
            reason: isValid ? null : 'Guía no encontrada en FedEx ni en Sistema'
          };
        })
      );
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Devuelve el trackResult "ganador" de FedEx (mejor generación, con reintento label-only)
   * o null. Arbitraje compartido por `getBestFedexStatus` (string para UI) y
   * `resolveNoVanOutcome` (códigos para ingreso).
   */
  private async getWinningTrackResult(trackingNumber: string): Promise<any | null> {
    let response = await this.fedexService.trackPackage(trackingNumber);
    let results = response?.output?.completeTrackResults?.[0]?.trackResults || [];

    // 1. Manejo de reintentos (label-only: solo OC con <=1 scan)
    const isLabelOnly = results.some(r => r.latestStatusDetail?.code === 'OC' && (r.scanEvents?.length || 0) <= 1);
    if (results.length === 0 || isLabelOnly) {
      const retry = await this.fedexService.trackPackage(trackingNumber, undefined);
      results = retry?.output?.completeTrackResults?.[0]?.trackResults || results;
    }

    if (results.length === 0) return null;

    // 2. Selección de la generación (UniqueID): la secuencia más alta = generación más reciente.
    return selectLatestGeneration(results);
  }

  /**
   * Resuelve el estatus FedEx AUTORITATIVO de una guía "No VAN" para decidir el ingreso.
   * Trabaja sobre los CÓDIGOS de FedEx (no el string lossy de `getBestFedexStatus`):
   *  - Entregado: header/scan 'DL' ⇒ delivered=true.
   *  - Excepción de entrega (DEX): header/scan 'DE' ⇒ dexCode = código específico (03/07/08…).
   *  - Otro estatus (tránsito, etc.): resolved=true, sin cobro por código.
   *  - No encontrado / error: resolved=false ⇒ no se cobra.
   */
  private async resolveNoVanOutcome(trackingNumber: string): Promise<NoVanFedexOutcome> {
    try {
      return noVanOutcomeFromTrack(trackingNumber, await this.getWinningTrackResult(trackingNumber));
    } catch (error) {
      this.logger.error(`[NoVan:${trackingNumber}] resolveNoVanOutcome error: ${error.message}`);
      return { trackingNumber, delivered: false, dexCode: null, resolved: false };
    }
  }

  private async getBestFedexStatus(trackingNumber: string): Promise<string | null> {
    try {
      const winner = await this.getWinningTrackResult(trackingNumber);
      if (!winner) return null;

      // =================================================================================
      // 🛡️ EXTRACCIÓN DE ESTATUS Y CÓDIGOS DE EXCEPCIÓN
      // =================================================================================
      
      // Obtenemos los scans ordenados para tener la "verdad" del terreno
      const scans = winner.scanEvents || [];
      const sortedScans = [...scans].sort((a, b) => 
        new Date(b.date).getTime() - new Date(a.date).getTime()
      );
      const latestScan = sortedScans[0];

      // Datos del Header
      const headerCode = winner.latestStatusDetail?.code; // Ej: "DE"
      const headerDesc = (winner.latestStatusDetail?.description || '').trim();

      // Si es una excepción ("DE" - Delivery Exception), buscamos el código específico (07, 03, etc.)
      if (headerCode === 'DE' || latestScan?.eventType === 'DE') {
        // Prioridad 1: Código en el Scan más reciente
        // Prioridad 2: Motivo en Ancillary Details del Header
        const specificCode = latestScan?.exceptionCode || winner.latestStatusDetail?.ancillaryDetails?.[0]?.reason;
        
        if (specificCode) {
          this.logger.log(`[NoVan:${trackingNumber}] Excepción detectada. Código: ${specificCode}`);
          return `DEX ${specificCode}`; // Retornamos "DEX 07", "DEX 03", etc.
        }
      }

      // --- ARBITRAJE ESTÁNDAR SI NO ES EXCEPCIÓN ---
      const headerStatus = (winner.latestStatusDetail?.statusByLocale || winner.latestStatusDetail?.description || '').trim();
      const scanStatus = (latestScan?.derivedStatus || latestScan?.eventDescription || '').trim();

      if (scanStatus && headerStatus.toLowerCase() !== scanStatus.toLowerCase()) {
        return scanStatus;
      }

      return headerStatus || scanStatus || 'UNKNOWN';

    } catch (error) {
      this.logger.error(`[NoVan:${trackingNumber}] Error en arbitraje: ${error.message}`);
      return null;
    }
  }

  private async findPackageInLocalDB(queryRunner: any, tn: string) {
    const tables = ['shipment', 'charge_shipment'];
    for (const table of tables) {
      const res = await queryRunner.query(
        `SELECT status FROM ${table} WHERE trackingNumber = ? ORDER BY createdAt DESC LIMIT 1`,
        [tn]
      );
      if (res.length > 0) return { status: res[0].status, isCharge: table === 'charge_shipment' };
    }
    return null;
}

  async sendByEmail(pdfFile: Express.Multer.File, excelFile: Express.Multer.File, routeClosureId: string){
    const routeClosure = await this.routeClouseRepository.findOne(
      {
        where: {
          id: routeClosureId
        },
        relations: ['subsidiary', 'packageDispatch', 'packageDispatch.drivers']
      });

    // Unificación "Cierre de Ruta": detrás de flag, el backend genera PDF/Excel por el
    // Motor de Plantillas (plantilla canónica única). Si algo falla, se conservan los
    // archivos subidos por el frontend (respaldo). Flag OFF => comportamiento actual intacto.
    if (process.env.DOC_ENGINE_ROUTE_CLOSURE === 'true') {
      try {
        const input = await this.loadRouteClosureInput(routeClosureId);
        const gen = await this.renderRouteClosureDocuments(input);
        if (gen.pdf) pdfFile = { ...pdfFile, buffer: gen.pdf };
        if (gen.excel) excelFile = { ...excelFile, buffer: gen.excel };
      } catch (e: any) {
        this.logger.warn(`Motor route_closure falló; uso archivos subidos: ${e?.message}`);
      }
    }

    return await this.mailService.sendHighPriorityRouteClosureEmail(pdfFile, excelFile, routeClosure);
  }

  /** Genera PDF+Excel de "Cierre de Ruta" por el motor. Si un formato no entrega buffer, queda undefined (respaldo). */
  async renderRouteClosureDocuments(input: RouteClosureInput): Promise<{ pdf?: Buffer; excel?: Buffer }> {
    const data = buildRouteClosureData(input);
    const [pdf, excel] = await Promise.all([
      this.templateService.render('route_closure_pdf', data).then((r) => r.buffer).catch(() => undefined),
      this.templateService.render('route_closure_excel', data).then((r) => r.buffer).catch(() => undefined),
    ]);
    return { pdf, excel };
  }

  /**
   * Carga el RouteClosure + su despacho y arma el RouteClosureInput (espejo backend de
   * RouteClosurePDF/generateRouteClosureExcel). `payment` incluido en las relations de
   * shipments/chargeShipments/returnedPackages/podPackages (cobros del data-provider).
   *
   * Gaps conocidos (no rompen: flag OFF por defecto):
   * - `ShipmentNotInFiles` (paquetes "No VAN") no persiste `status` (solo transitorio en el
   *   flujo de validación FedEx del frontend) → se manda vacío ('N/A').
   * - Los ChargeShipment devueltos/entregados NO están en `returnedPackages`/`podPackages`
   *   (limitación existente de esas relaciones M2M, ver comentario en `create()`); sí cuentan
   *   en `allPackages` (para conteos totales/cobros).
   */
  private async loadRouteClosureInput(routeClosureId: string): Promise<RouteClosureInput> {
    const closure = await this.routeClouseRepository.findOne({
      where: { id: routeClosureId },
      relations: [
        'subsidiary',
        'packageDispatch', 'packageDispatch.drivers', 'packageDispatch.routes', 'packageDispatch.vehicle', 'packageDispatch.subsidiary',
        'packageDispatch.shipments', 'packageDispatch.shipments.payment',
        'packageDispatch.chargeShipments', 'packageDispatch.chargeShipments.payment',
        'returnedPackages', 'returnedPackages.payment', 'returnedPackages.statusHistory',
        'podPackages', 'podPackages.payment',
      ],
    });

    const lastExceptionCode = (s: any): string | undefined => {
      const history = (s.statusHistory ?? []).slice().sort(
        (a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      );
      return history[0]?.exceptionCode || undefined;
    };
    const mapPkg = (s: any): RouteClosurePackage => ({
      trackingNumber: s.trackingNumber,
      jd: s.dhlUniqueId || undefined, // JD (pieza DHL): principal para DHL
      recipientName: s.recipientName,
      recipientAddress: s.recipientAddress,
      recipientPhone: s.recipientPhone,
      commitDateTime: s.commitDateTime ? new Date(s.commitDateTime).toISOString() : undefined,
      shipmentType: s.shipmentType,
      status: s.status,
      exceptionCode: lastExceptionCode(s),
      payment: s.payment ? { amount: s.payment.amount, type: s.payment.type } : null,
    });

    const dispatch = closure?.packageDispatch;
    const allPackages: RouteClosurePackage[] = [
      ...((dispatch as any)?.shipments ?? []).map(mapPkg),
      ...((dispatch as any)?.chargeShipments ?? []).map(mapPkg),
    ];

    // POD/Entregados del segundo step. `closure.podPackages` (M2M) solo guarda ENVÍOS
    // (las cargas se excluyen al crear por la limitación de FK). Para que los ENTREGADOS
    // se cuenten completos —incluidas las CARGAS y DHL— sumamos las cargas del despacho
    // con estatus ENTREGADO. Dedup por tracking para no contar doble.
    const deliveredCharges: RouteClosurePackage[] = ((dispatch as any)?.chargeShipments ?? [])
      .filter((c: any) => c.status === ShipmentStatusType.ENTREGADO)
      .map(mapPkg);
    const podFromClosure: RouteClosurePackage[] = (closure?.podPackages ?? []).map(mapPkg);
    const podSeen = new Set(podFromClosure.map((p) => p.trackingNumber));
    const podPackages: RouteClosurePackage[] = [
      ...podFromClosure,
      ...deliveredCharges.filter((p) => !podSeen.has(p.trackingNumber)),
    ];

    // "No VAN" (ShipmentNotInFiles): no es relation de RouteClosure, se consulta aparte por routeClosureId.
    let noVanPackages: RouteClosureNoVanPackage[] = [];
    try {
      const noVanRows = await this.dataSource.getRepository(ShipmentNotInFiles).find({ where: { routeClosureId } });
      noVanPackages = noVanRows.map((r) => ({ trackingNumber: r.trackingNumber, status: 'N/A' }));
    } catch (e: any) {
      this.logger.warn(`No se pudieron cargar paquetes No VAN para ${routeClosureId}: ${e?.message}`);
    }

    return {
      subsidiaryName: closure?.subsidiary?.name ?? dispatch?.subsidiary?.name ?? 'N/A',
      vehicleName: dispatch?.vehicle?.name,
      drivers: (dispatch?.drivers ?? []).map((d: any) => ({ name: d.name })),
      routes: (dispatch?.routes ?? []).map((r: any) => ({ name: r.name })),
      trackingNumber: dispatch?.trackingNumber ?? '',
      kmsInitial: dispatch?.kms,
      kmsFinal: closure?.actualKms,
      dispatchCreatedAt: dispatch?.createdAt,
      allPackages,
      returnedPackages: (closure?.returnedPackages ?? []).map(mapPkg),
      podPackages,
      noVanPackages,
      collections: closure?.collections ?? [],
    };
  }

  async remove(id: string) {
    return await this.routeClouseRepository.delete(id);
  }
}
