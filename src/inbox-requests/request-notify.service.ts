import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { InboxRequest, InboxRequestGuide } from '../entities/inbox-request.entity';
import { OpsAlertSubsidiary } from '../entities/ops-alert.entity';
import { WhatsappTemplate } from '../entities/whatsapp-template.entity';
import { OpsAlertsService } from '../ops-alerts/ops-alerts.service';
import { SendContext, SendLogService } from '../ops-alerts/send-log.service';
import { InboxRequestsService } from './inbox-requests.service';
import { buildDriverMessage, buildFollowUpMessage, buildManagerMessage, DriverType, toWhatsappNumber } from './request-messages.util';
import { DispatchInfo, RequestRecordsService } from './request-records.service';

const MIN = 60_000;
const DRIVER_TYPES = ['entregar', 'regresar', 'localizar'];
/** Un aviso automático que no pudo salir se deja de intentar después de esto. */
const MAX_CAPTION = 900;
const GIVE_UP_MS = 24 * 60 * MIN;
/** Reintentos cada vez más espaciados: 5, 10, 20, 40 y máximo 60 minutos. */
export const retryDelayMs = (attempts: number): number => Math.min(60, 5 * 2 ** Math.max(0, attempts - 1)) * MIN;

export interface NotifyOptions {
  /** Botón "Avisar": manda aunque los avisos automáticos estén apagados. */
  manual?: { userId: string | null; name: string | null };
}
export interface NotifyReport { drivers: number; managers: number; errors: string[] }

/** Avisos por WhatsApp de una solicitud: chofer que trae la guía, encargados (con Excel) y seguimiento. */
@Injectable()
export class RequestNotifyService {
  private readonly logger = new Logger(RequestNotifyService.name);

  constructor(
    @InjectRepository(InboxRequest) private readonly reqRepo: Repository<InboxRequest>,
    @InjectRepository(InboxRequestGuide) private readonly guideRepo: Repository<InboxRequestGuide>,
    @InjectRepository(OpsAlertSubsidiary) private readonly subRepo: Repository<OpsAlertSubsidiary>,
    @InjectRepository(WhatsappTemplate) private readonly templates: Repository<WhatsappTemplate>,
    private readonly requests: InboxRequestsService,
    private readonly records: RequestRecordsService,
    private readonly ops: OpsAlertsService,
    private readonly sendLog: SendLogService,
  ) {}

  /** Una vuelta: avisos pendientes de todas las solicitudes que lo permiten. */
  async runPending(): Promise<void> {
    const s = await this.requests.getSettings();
    if (!s.driversEnabled && !s.managersEnabled) return;
    const list = await this.reqRepo
      .createQueryBuilder('r')
      // Una que se resolvió al llegar también se avisa a los encargados.
      .where("(r.status = 'abierta' OR (r.managerNotifiedAt IS NULL AND r.resolvedById IS NULL)) AND r.lastMessageAt >= :since", { since: new Date(Date.now() - 15 * 24 * 60 * MIN) })
      .getMany();
    for (const r of list) {
      try {
        await this.run(r.id);
      } catch (e: any) {
        this.logger.error(`📌 [solicitudes] avisos ${r.id}: ${e?.message ?? e}`);
      }
    }
  }

  async run(requestId: string, o: NotifyOptions = {}): Promise<NotifyReport> {
    const report: NotifyReport = { drivers: 0, managers: 0, errors: [] };
    const s = await this.requests.getSettings();
    let r = await this.reqRepo.findOneByOrFail({ id: requestId });
    const allowed = (on: boolean, at: Date | null) => !!o.manual || (on && !!at && r.receivedAt >= at);
    const toDrivers = allowed(s.driversEnabled, s.driversEnabledAt) && r.status === 'abierta' && DRIVER_TYPES.includes(r.type);
    const toManagers = allowed(s.managersEnabled, s.managersEnabledAt);
    if ((!toDrivers && !toManagers) || !r.subsidiaryId || !r.validatedAt) return report;

    let guides = await this.guideRepo.find({ where: { requestId } });
    const pending = () => ({
      drivers: toDrivers ? guides.filter((g) => this.driverDue(r, g, !!o.manual)) : [],
      managers: toManagers && this.managersDue(r, guides, !!o.manual),
    });
    const p0 = pending();
    const follow = toManagers && !o.manual && r.status === 'abierta';
    if (!p0.drivers.length && !p0.managers && !(follow && this.followDue(r, guides))) return report;

    // Justo antes de avisar se vuelve a validar: pudo entregarse o cambiar de ruta.
    r = await this.requests.refresh(requestId, { force: true });
    guides = await this.guideRepo.find({ where: { requestId } });
    if (!o.manual && r.carrier === 'fedex' && guides.some((g) => this.waitingFedex(g))) return report;

    const disp = await this.records.dispatches(guides.map((g) => g.dispatchId ?? ''));
    const ctx: SendContext = { origin: 'solicitud', sentById: o.manual?.userId ?? null, sentByName: o.manual?.name ?? null, subsidiaryId: r.subsidiaryId, consNumber: null, inboxMessageId: r.inboxMessageId };
    const p = pending();
    if (r.status === 'abierta') await this.notifyDrivers(r, p.drivers, disp, ctx, report);
    guides = await this.guideRepo.find({ where: { requestId } });
    if (p.managers) await this.notifyManagers(r, guides, disp, ctx, report);
    else if (follow && r.status === 'abierta') await this.followUp(r, guides, ctx, report);
    return report;
  }

  /** FedEx no ha respondido y aún no pasan los 10 minutos de espera. */
  private waitingFedex(g: InboxRequestGuide): boolean {
    if (g.situation === 'no_se_hace') return false;
    if (g.fedexFailingSince) return Date.now() - +g.fedexFailingSince < 10 * MIN;
    return !g.fedexCheckedAt;
  }

  private driverDue(r: InboxRequest, g: InboxRequestGuide, manual: boolean): boolean {
    if (!g.maxPriority || !g.dispatchId || g.driverNotifiedDispatchId === g.dispatchId) return false;
    if (manual) return true;
    return !g.driverClaimAt || Date.now() - +g.driverClaimAt >= retryDelayMs(g.driverAttempts);
  }

  private managersDue(r: InboxRequest, guides: InboxRequestGuide[], manual: boolean): boolean {
    if (manual) return true;
    if (r.managerNotifiedAt && !guides.some((g) => !g.managerNotifiedAt)) return false;
    if (Date.now() - +r.lastMessageAt > GIVE_UP_MS) return false;
    return !r.managerClaimAt || Date.now() - +r.managerClaimAt >= retryDelayMs(r.managerAttempts);
  }

  private limitDue(r: InboxRequest): boolean {
    const left = r.deadlineAt ? +r.deadlineAt - Date.now() : -1;
    return !r.limitNotifiedAt && !r.firstAnsweredAt && left > 0 && left <= 60 * MIN;
  }
  private followDue(r: InboxRequest, guides: InboxRequestGuide[]): boolean {
    return !!r.managerNotifiedAt && (this.limitDue(r) || guides.some((g) => g.dexAt && !g.dexNotifiedAt && g.situation === 'atender'));
  }

  // ------------------------------------------------------------------ chofer

  /** Aparta la fila antes de enviar: si dos procesos coinciden, solo uno manda. */
  private async claimGuide(g: InboxRequestGuide): Promise<boolean> {
    const res = await this.guideRepo
      .createQueryBuilder()
      .update()
      .set({ driverClaimAt: new Date(), driverAttempts: () => 'driverAttempts + 1' })
      .where('id = :id AND driverAttempts = :n AND (driverNotifiedDispatchId IS NULL OR driverNotifiedDispatchId <> :d)', { id: g.id, n: g.driverAttempts, d: g.dispatchId })
      .execute();
    return !!res.affected;
  }

  private async notifyDrivers(r: InboxRequest, due: InboxRequestGuide[], disp: Map<string, DispatchInfo>, ctx: SendContext, report: NotifyReport) {
    const groups = new Map<string, InboxRequestGuide[]>();
    for (const g of due) groups.set(g.dispatchId!, [...(groups.get(g.dispatchId!) ?? []), g]);
    for (const [dispatchId, list] of groups) {
      const d = disp.get(dispatchId);
      // Se apartan también las que no se pueden avisar: así se reintentan espaciadas y no en cada vuelta.
      const mine: InboxRequestGuide[] = [];
      for (const g of list) if (await this.claimGuide(g)) mine.push(g);
      if (!mine.length) continue;
      const ids = In(mine.map((g) => g.id));
      if (!d || d.stale) {
        await this.guideRepo.update({ id: ids }, { driverError: 'La salida es de días anteriores y no se ha cerrado' });
        continue;
      }
      const phones = d.drivers.map((x) => ({ name: x.name, id: toWhatsappNumber(x.phone) })).filter((x): x is { name: string; id: string } => !!x.id);
      if (!phones.length) {
        const error = d.drivers.length ? 'El chofer no tiene un teléfono válido' : 'La salida no tiene chofer';
        await this.guideRepo.update({ id: ids }, { driverError: error });
        continue;
      }
      const recs = await this.records.records(mine.map((g) => g.trackingNumber));
      const tpl = await this.templates.findOne({ where: { key: `solicitud_${r.type}`, active: true } });
      const text = buildDriverMessage({
        type: r.type as DriverType, deadline: r.deadlineAt, routeName: d.routeName, vehicle: d.vehicle, template: tpl?.body,
        guides: mine.map((g) => recs.get(g.trackingNumber)?.find((x) => x.id === g.recordId) ?? { trackingNumber: g.trackingNumber, recipientName: null, recipientAddress: null, recipientZip: null }),
      });
      const results = await Promise.all(phones.map((x) => this.sendLog.whatsappTo({ id: x.id, name: x.name }, text, ctx, `Chofer · ${r.subject}`.slice(0, 250))));
      const ok = phones.filter((_, i) => results[i].status === 'enviado');
      const error = results.find((x) => x.status !== 'enviado')?.error?.slice(0, 500) ?? null;
      if (ok.length) {
        await this.guideRepo.update({ id: ids }, { driverNotifiedAt: new Date(), driverNotifiedDispatchId: dispatchId, driverNotifiedName: ok.map((x) => x.name).join(', ').slice(0, 250), driverError: null, driverAttempts: 0, driverClaimAt: null });
        report.drivers += ok.length;
      } else {
        await this.guideRepo.update({ id: ids }, { driverError: error ?? 'No se pudo enviar' });
        report.errors.push(`Chofer: ${error ?? 'no se pudo enviar'}`);
      }
    }
  }

  // ------------------------------------------------------------------ encargados

  private link(r: InboxRequest): string {
    return `${String(process.env.FRONTEND_URL ?? '').replace(/\/+$/, '')}/correos/bandeja?modo=solicitudes&solicitud=${r.id}`;
  }

  private async managers(subsidiaryId: string) {
    const c = await this.subRepo.findOne({ where: { subsidiaryId } });
    let to: { id: string; name: string | null }[] = [
      ...(c?.whatsappNumbers ?? []).map((n) => ({ id: toWhatsappNumber(n) ?? n, name: null })),
      ...(c?.whatsappGroups ?? []),
    ];
    if (!to.length) to = await this.ops.generalGroups();
    return { to: to.filter((x, i) => to.findIndex((y) => y.id === x.id) === i), userIds: c?.managerUserIds ?? [] };
  }

  private async subsidiaryName(id: string): Promise<string> {
    const r: any[] = await this.reqRepo.query('SELECT name FROM subsidiary WHERE id = ?', [id]);
    return r[0]?.name ?? 'Sucursal';
  }

  private async claimRequest(r: InboxRequest): Promise<boolean> {
    const res = await this.reqRepo
      .createQueryBuilder()
      .update()
      .set({ managerClaimAt: new Date(), managerAttempts: () => 'managerAttempts + 1' })
      .where('id = :id AND managerAttempts = :n', { id: r.id, n: r.managerAttempts })
      .execute();
    return !!res.affected;
  }

  private async notifyManagers(r: InboxRequest, guides: InboxRequestGuide[], disp: Map<string, DispatchInfo>, ctx: SendContext, report: NotifyReport) {
    if (!(await this.claimRequest(r))) return;
    const attempt = r.managerAttempts;
    const live = guides.filter((g) => g.situation === 'atender');
    const tn = (l: InboxRequestGuide[]) => l.map((g) => g.trackingNumber);
    const isStale = (g: InboxRequestGuide) => !!g.dispatchId && !!disp.get(g.dispatchId)?.stale;
    const told = live.filter((g) => g.dispatchId && g.driverNotifiedDispatchId === g.dispatchId);
    const byDriver = new Map<string, number>();
    for (const g of told) byDriver.set(g.driverNotifiedName ?? 'chofer', (byDriver.get(g.driverNotifiedName ?? 'chofer') ?? 0) + 1);
    const onRoute = live.filter((g) => g.dispatchId && !told.includes(g) && !isStale(g));
    const hasPhone = (g: InboxRequestGuide) => !!disp.get(g.dispatchId!)?.drivers.some((d) => toWhatsappNumber(d.phone));
    const text = buildManagerMessage({
      subsidiaryName: await this.subsidiaryName(r.subsidiaryId!), subject: r.subject, type: r.type, total: guides.length, deadline: r.deadlineAt, link: this.link(r),
      notified: [...byDriver].map(([driver, count]) => ({ driver, count })),
      noPhone: DRIVER_TYPES.includes(r.type) ? tn(onRoute.filter((g) => !hasPhone(g))) : [],
      notNotified: tn(DRIVER_TYPES.includes(r.type) ? onRoute.filter(hasPhone) : onRoute),
      staleRoute: tn(live.filter(isStale)),
      waiting: tn(live.filter((g) => g.recordId && !g.dispatchId)),
      missing: tn(live.filter((g) => !g.recordId)),
      review: tn(guides.filter((g) => g.situation === 'revisar')),
      stopped: guides.filter((g) => g.situation === 'no_se_hace').length,
    });
    const { to, userIds } = await this.managers(r.subsidiaryId!);
    const delivered = new Set(ctx.sentById ? [] : r.managerDelivered ?? []);
    const title = `Encargados · ${r.subject}`.slice(0, 250);
    const errors: string[] = to.length ? [] : ['No hay encargados ni grupos de WhatsApp configurados para la sucursal'];
    const file = guides.length ? await this.requests.excel(r.id) : null;
    for (const t of to.filter((x) => !delivered.has(x.id))) {
      const res = await this.sendWithFile(t, text, file, ctx, title);
      if (res.status === 'enviado') { delivered.add(t.id); report.managers++; } else errors.push(res.error ?? 'No se pudo enviar');
    }
    // Campana: una sola vez por aviso, también si WhatsApp falla (a los usuarios de la sucursal si no hay encargados).
    if (attempt === 0 || ctx.sentById) {
      const users = userIds.length ? userIds : errors.length ? await this.ops.subsidiaryUsers(r.subsidiaryId!) : [];
      await this.sendLog
        .notifyUsers(users, { type: 'inbox.request', title: `Correo prioritario: ${r.subject}`.slice(0, 250), body: errors.length ? `${guides.length} guía(s). El aviso por WhatsApp no salió: ${errors[0]}` : `${guides.length} guía(s) por revisar`, severity: 'warning', link: `/correos/bandeja?modo=solicitudes&solicitud=${r.id}`, entityId: r.id }, ctx)
        .catch((e) => this.logger.warn(`[solicitudes] campana: ${e?.message ?? e}`));
    }
    if (errors.length) {
      await this.reqRepo.update(r.id, { managerError: errors[0].slice(0, 500), managerDelivered: [...delivered] });
      report.errors.push(`Encargados: ${errors[0]}`);
      return;
    }
    await this.reqRepo.update(r.id, { managerNotifiedAt: new Date(), managerError: null, managerDelivered: null, managerAttempts: 0, managerClaimAt: null });
    if (guides.length) await this.guideRepo.update({ id: In(guides.map((g) => g.id)) }, { managerNotifiedAt: new Date() });
  }

  /** El pie de un archivo admite poco texto: si es largo, va como mensaje y el Excel aparte. */
  private async sendWithFile(t: { id: string; name: string | null }, text: string, file: { filename: string; buffer: Buffer } | null, ctx: SendContext, title: string) {
    if (!file) return this.sendLog.whatsappTo(t, text, ctx, title);
    if (text.length <= MAX_CAPTION) return this.sendLog.whatsappDocumentTo(t, file, text, ctx, title);
    const res = await this.sendLog.whatsappTo(t, text, ctx, title);
    return res.status === 'enviado' ? this.sendLog.whatsappDocumentTo(t, file, 'Guías de la solicitud', ctx, title) : res;
  }

  // ------------------------------------------------------------------ seguimiento

  /** DEX o límite cercano: una vez por motivo. Se marca antes de enviar para no repetir. */
  private async followUp(r: InboxRequest, guides: InboxRequestGuide[], ctx: SendContext, report: NotifyReport) {
    if (!this.followDue(r, guides)) return;
    const { to } = await this.managers(r.subsidiaryId!);
    if (!to.length) return;
    const base = { subsidiaryName: await this.subsidiaryName(r.subsidiaryId!), subject: r.subject, deadline: r.deadlineAt, link: this.link(r) };
    const send = async (text: string) => {
      const res = await Promise.all(to.map((t) => this.sendLog.whatsappTo(t, text, ctx, `Seguimiento · ${r.subject}`.slice(0, 250))));
      const sent = res.filter((x) => x.status === 'enviado').length;
      report.managers += sent;
      return sent > 0;
    };
    const dex = guides.filter((g) => g.dexAt && !g.dexNotifiedAt && g.situation === 'atender');
    if (dex.length) {
      const ids = In(dex.map((g) => g.id));
      await this.guideRepo.update({ id: ids }, { dexNotifiedAt: new Date() });
      if (!(await send(buildFollowUpMessage({ ...base, kind: 'dex', guides: dex.map((g) => g.trackingNumber) })))) await this.guideRepo.update({ id: ids }, { dexNotifiedAt: null });
    }
    const open = guides.filter((g) => g.situation !== 'no_se_hace');
    if (this.limitDue(r) && open.length) {
      await this.reqRepo.update(r.id, { limitNotifiedAt: new Date() });
      if (!(await send(buildFollowUpMessage({ ...base, kind: 'limite', guides: open.map((g) => g.trackingNumber) })))) await this.reqRepo.update(r.id, { limitNotifiedAt: null });
    }
  }
}
