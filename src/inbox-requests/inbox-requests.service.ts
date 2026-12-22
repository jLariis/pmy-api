import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import { join } from 'path';
import { In, IsNull, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { InboxAttachment } from '../entities/inbox-attachment.entity';
import { InboxConsolidation } from '../entities/inbox-consolidation.entity';
import { InboxMessage } from '../entities/inbox-message.entity';
import { InboxRequest, InboxRequestAnswer, InboxRequestGuide, InboxRequestSettings } from '../entities/inbox-request.entity';
import { FedexStatusResolver } from '../fedex-status/fedex-status.resolver';
import type { LatestStatusResult } from '../fedex-status/fedex-status.types';
import { isSpreadsheet, workbookSheets } from '../inbox/attachment-classify.util';
import { DEX } from '../monitoring/live-v2/live-v2.util';
import { answeredInTime, answeredRequests, answerState, autoCloseAt, isOwnReply, summarizeAnswers } from './request-answer.util';
import { decideGuide, isMaxPriority, pickCurrent, stopReason, staleBefore } from './request-guide.util';
import { RequestRecord, RequestRecordsService } from './request-records.service';
import { baseSubject, classifyRequest, DEFAULT_RULES, guidesInText, isAuthorizedForwarder, isForward, isReply, parseDeadline, REQUEST_TYPES, RequestRule, RequestType } from './request-rules.util';
import { buildRequestExcel } from './request-excel.util';
import { formatDeadline } from './request-messages.util';
import { TYPE_LABEL } from './request-rules.util';

export type Scope = string[] | null;

const DAY = 86_400_000;
/** Al arrancar solo se revisan correos recientes; los viejos se quedan como estaban. */
const LOOKBACK_DAYS = 7;
const ANSWER_LOOKBACK_DAYS = 30;
/** Hasta cuándo un correo nuevo puede sumarse a una solicitud del mismo asunto. */
const THREAD_DAYS = 10;
const FEDEX_EVERY_MS = 10 * 60_000;
/** FedEx se deja de consultar sola en solicitudes más viejas que esto (sigue el botón). */
const FEDEX_MAX_AGE_DAYS = 15;
const UPLOADABLE = new Set(['master', 'master_aereo', 'f2', 'dhl']);
const PUBLIC_DOMAINS = new Set(['gmail.com', 'hotmail.com', 'outlook.com', 'live.com', 'yahoo.com', 'icloud.com']);

/** Crea las solicitudes a partir de los correos, valida sus guías (sistema + FedEx) y las da por resueltas. */
@Injectable()
export class InboxRequestsService {
  private readonly logger = new Logger(InboxRequestsService.name);

  constructor(
    @InjectRepository(InboxRequest) private readonly reqRepo: Repository<InboxRequest>,
    @InjectRepository(InboxRequestGuide) private readonly guideRepo: Repository<InboxRequestGuide>,
    @InjectRepository(InboxRequestAnswer) private readonly answerRepo: Repository<InboxRequestAnswer>,
    @InjectRepository(InboxRequestSettings) private readonly settingsRepo: Repository<InboxRequestSettings>,
    @InjectRepository(InboxMessage) private readonly msgRepo: Repository<InboxMessage>,
    @InjectRepository(InboxAttachment) private readonly attRepo: Repository<InboxAttachment>,
    @InjectRepository(InboxConsolidation) private readonly consRepo: Repository<InboxConsolidation>,
    private readonly records: RequestRecordsService,
    private readonly fedex: FedexStatusResolver,
    private readonly config: ConfigService,
  ) {}

  // ------------------------------------------------------------------ configuración

  async getSettings(): Promise<InboxRequestSettings> {
    const s = (await this.settingsRepo.find({ take: 1 }))[0];
    if (s) return s;
    const own = String(this.config.get('INBOX_IMAP_USER') ?? '').split('@')[1]?.trim().toLowerCase();
    return this.settingsRepo.save(this.settingsRepo.create({ rules: DEFAULT_RULES, forwarders: own && !PUBLIC_DOMAINS.has(own) ? [own] : [] }));
  }

  async updateSettings(p: Partial<Pick<InboxRequestSettings, 'driversEnabled' | 'managersEnabled' | 'rules' | 'forwarders' | 'autoCloseDays'>>): Promise<InboxRequestSettings> {
    const s = await this.getSettings();
    for (const k of ['drivers', 'managers'] as const) {
      const on = p[`${k}Enabled`];
      if (on === undefined) continue;
      if (typeof on !== 'boolean') throw new BadRequestException('Indica si se activa o se apaga');
      if (on && !s[`${k}Enabled`]) s[`${k}EnabledAt`] = new Date();
      s[`${k}Enabled`] = on;
    }
    if (p.autoCloseDays !== undefined) {
      const n = Number(p.autoCloseDays);
      if (!Number.isInteger(n) || n < 0 || n > 60) throw new BadRequestException('Los días para cerrar van de 0 a 60');
      s.autoCloseDays = n;
    }
    if (p.forwarders !== undefined) {
      const list = [...new Set((p.forwarders ?? []).map((x) => String(x).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
      const bad = list.find((x) => !/^([\w.+-]+@)?[\w-]+(\.[\w-]+)+$/.test(x));
      if (bad) throw new BadRequestException(`"${bad}" no es un correo ni un dominio válido`);
      const open = list.find((x) => PUBLIC_DOMAINS.has(x));
      if (open) throw new BadRequestException(`"${open}" es un dominio público: escribe el correo completo de la persona`);
      s.forwarders = list;
    }
    if (p.rules !== undefined) {
      const rules: RequestRule[] = (p.rules ?? []).map((r) => ({ type: r.type, phrases: [...new Set((r.phrases ?? []).map((x) => baseSubject(String(x))).filter(Boolean))] }));
      const types = REQUEST_TYPES.filter((t) => t !== 'otro');
      if (rules.length !== types.length || !types.every((t) => rules.some((r) => r.type === t))) throw new BadRequestException('Las reglas no están completas');
      s.rules = rules;
      // Los correos recientes que no eran solicitud (ni respuesta) se vuelven a revisar con las reglas nuevas.
      await this.msgRepo.update({ requestId: IsNull(), receivedAt: MoreThanOrEqual(new Date(Date.now() - LOOKBACK_DAYS * DAY)) }, { requestCheckedAt: null });
    }
    return this.settingsRepo.save(s);
  }

  // ------------------------------------------------------------------ correos → solicitudes

  /** Revisa los correos nuevos ya procesados por la bandeja. */
  async syncNew(): Promise<number> {
    const msgs = await this.msgRepo.find({
      where: { requestCheckedAt: IsNull(), status: Not(In(['ignorado', 'error', 'nuevo'])), receivedAt: MoreThanOrEqual(new Date(Date.now() - LOOKBACK_DAYS * DAY)) },
      order: { receivedAt: 'ASC' },
      take: 200,
    });
    if (!msgs.length) return 0;
    const { rules, forwarders } = await this.getSettings();
    let created = 0;
    for (const m of msgs) {
      if (isOwnReply(m, forwarders)) continue; // la une syncAnswers
      const requestId = await this.fromMessage(m, rules, isAuthorizedForwarder(m.fromAddress, forwarders));
      await this.msgRepo.update(m.id, { requestId, requestCheckedAt: new Date() });
      if (requestId) created++;
    }
    return created;
  }

  /** Une nuestros "RE:" a las solicitudes que contestan. Corre después de syncNew. */
  async syncAnswers(): Promise<number> {
    const { forwarders } = await this.getSettings();
    const msgs = (
      await this.msgRepo.find({ where: { requestCheckedAt: IsNull(), receivedAt: MoreThanOrEqual(new Date(Date.now() - ANSWER_LOOKBACK_DAYS * DAY)) }, order: { receivedAt: 'ASC' } })
    ).filter((m) => isOwnReply(m, forwarders));
    let linked = 0;
    for (const m of msgs) {
      const keys = await this.reqRepo.find({ where: { threadKey: baseSubject(m.subject).slice(0, 190) } });
      const rows = keys.length ? await this.guideRepo.find({ where: { requestId: In(keys.map((k) => k.id)) }, select: ['requestId', 'trackingNumber'] }) : [];
      const own = [...guidesInText(m.subject), ...guidesInText(m.textTop), ...guidesInText(m.textTop, 'dhl')];
      const guides = own.length ? own : [...guidesInText(m.textBody), ...guidesInText(m.textBody, 'dhl')]; // el historial, si no menciona ninguna
      const hits = answeredRequests(m, guides, keys.map((k) => ({ ...k, guides: rows.filter((g) => g.requestId === k.id).map((g) => g.trackingNumber) })));
      for (const r of hits) {
        if (!(await this.answerRepo.countBy({ requestId: r.id, inboxMessageId: m.id })))
          await this.answerRepo.save(this.answerRepo.create({ requestId: r.id, inboxMessageId: m.id, answeredAt: m.receivedAt, byName: (m.fromName || m.fromAddress).slice(0, 255), note: null }));
        await this.updateAnswered(r.id);
        linked++;
      }
      // Sin solicitud se vuelve a intentar un día: el correo de FedEx pudo fallar y entrar después.
      if (hits.length || Date.now() - +m.receivedAt > DAY) await this.msgRepo.update(m.id, { requestCheckedAt: new Date() });
    }
    return linked;
  }

  /** Recalcula si está respondida a partir de todas sus respuestas. */
  private async updateAnswered(id: string): Promise<void> {
    const [r, answers] = await Promise.all([this.reqRepo.findOneByOrFail({ id }), this.answerRepo.find({ where: { requestId: id } })]);
    const s = summarizeAnswers(r.lastMessageAt, answers);
    // Volvieron a escribir y el límite era el que ya contestamos: deja de contar.
    const expired = answerState(s) === 'volvio_a_escribir' && r.deadlineAt && r.deadlineAt < r.lastMessageAt;
    await this.reqRepo.update(id, { ...s, ...(expired ? { deadlineAt: null } : {}) });
  }

  /** "Ya se respondió por otro medio" (teléfono, WhatsApp, Hotmail). */
  async markAnswered(id: string, note: string | undefined, userName: string | null): Promise<void> {
    const text = String(note ?? '').trim();
    if (!text) throw new BadRequestException('Escribe cómo se respondió');
    const r = await this.reqRepo.findOneByOrFail({ id });
    if (r.status !== 'abierta') throw new BadRequestException('Esta solicitud ya está resuelta');
    await this.answerRepo.save(this.answerRepo.create({ requestId: id, inboxMessageId: null, answeredAt: new Date(), byName: userName || 'Usuario', note: text.slice(0, 500) }));
    await this.updateAnswered(id);
  }

  /** Cierra "Aclarar" y "Referencias" respondidas si FedEx no volvió a escribir en los días configurados. */
  async closeAnswered(now = new Date()): Promise<number> {
    const { autoCloseDays } = await this.getSettings();
    if (!autoCloseDays) return 0;
    const open = await this.reqRepo.find({ where: { status: 'abierta', type: In(['aclarar', 'referencias']), firstAnsweredAt: Not(IsNull()) } });
    const due = open.filter((r) => autoCloseAt(r, autoCloseDays)! <= now);
    for (const r of due) {
      const resolvedNote = `Respondida; ${r.carrier === 'dhl' ? 'DHL' : 'FedEx'} no volvió a escribir en ${autoCloseDays} ${autoCloseDays === 1 ? 'día' : 'días'}`;
      await this.reqRepo.update({ id: r.id, status: 'abierta', firstAnsweredAt: Not(IsNull()) }, { status: 'resuelta', resolvedAt: now, resolvedById: null, resolvedNote });
    }
    return due.length;
  }

  /** Texto donde vienen las guías: en un reenvío todo el correo; en los demás, solo el mensaje nuevo (no el historial). */
  private textOf(m: InboxMessage): string {
    return (isForward(m.subject) ? m.textBody : m.textTop) ?? m.textTop ?? '';
  }

  private async guidesInFiles(atts: InboxAttachment[], carrier: 'fedex' | 'dhl'): Promise<string[]> {
    const out: string[] = [];
    for (const a of atts.filter((x) => isSpreadsheet(x.filename))) {
      try {
        const sheets = workbookSheets(await fs.readFile(join(process.cwd(), a.storagePath)));
        out.push(...guidesInText(sheets.map((s) => JSON.stringify(s)).join('\n').replace(/\\t|\\n|"/g, '\n'), carrier));
      } catch {
        /* el archivo ya no está en disco */
      }
    }
    return out;
  }

  private async fromMessage(m: InboxMessage, rules: RequestRule[], own = false): Promise<string | null> {
    const type = classifyRequest(m.subject, rules);
    if (!type) return null;
    const [atts, cons] = await Promise.all([this.attRepo.find({ where: { inboxMessageId: m.id } }), this.consRepo.count({ where: { inboxMessageId: m.id } })]);
    // Con consolidado o archivo por subir es de "Para subir". Una lista de guías suelta (sin número de
    // consolidado) en un correo que SÍ pide algo por su asunto no lo es.
    const uploads = atts.filter((a) => UPLOADABLE.has(a.kind) && (type === 'otro' || !!a.consNumber || a.kindSource !== 'contenido'));
    if (cons || uploads.length) return null;

    const text = this.textOf(m);
    let guides = [...new Set([...guidesInText(m.subject), ...guidesInText(text, m.carrier), ...(await this.guidesInFiles(atts, m.carrier))])];
    const threadKey = baseSubject(m.subject).slice(0, 190);
    const thread = await this.findThread(m, threadKey, guides);
    // Respuesta de un hilo que no conocemos: lo único que queda es el historial.
    if (!thread && !guides.length) guides = guidesInText(m.textBody, m.carrier);

    const deadlineAt = parseDeadline(text, m.receivedAt);
    let req = thread;
    if (req) {
      const known = new Set((await this.guideRepo.find({ where: { requestId: req.id }, select: ['trackingNumber'] })).map((g) => g.trackingNumber));
      guides = guides.filter((g) => !known.has(g));
      const wroteBack = !own && m.receivedAt > req.lastMessageAt;
      if (wroteBack) req.lastMessageAt = m.receivedAt;
      if (deadlineAt && +deadlineAt !== +(req.deadlineAt ?? 0)) {
        req.deadlineAt = deadlineAt;
        req.limitNotifiedAt = null;
      }
      // Escribieron después de que la cerramos (o de que la contestamos y se cerró sola): vuelve a pendientes.
      const closedAt = req.resolvedById ? req.resolvedAt : req.answeredAt ?? req.resolvedAt;
      if (req.status === 'resuelta' && (guides.length || (wroteBack && !!closedAt && m.receivedAt > closedAt))) Object.assign(req, { status: 'abierta', resolvedAt: null, resolvedById: null, resolvedNote: null });
      await this.reqRepo.save(req);
      if (wroteBack && req.answeredAt) await this.updateAnswered(req.id);
    } else {
      req = await this.reqRepo.save(
        this.reqRepo.create({
          inboxMessageId: m.id, carrier: m.carrier, threadKey, subject: m.subject, fromAddress: m.fromAddress, fromName: m.fromName, type,
          subsidiaryId: null, receivedAt: m.receivedAt, lastMessageAt: m.receivedAt, deadlineAt, status: 'abierta',
        }),
      );
    }
    if (guides.length) await this.guideRepo.save(guides.map((trackingNumber) => this.guideRepo.create({ requestId: req!.id, trackingNumber })));
    return req.id;
  }

  /** Mismo asunto y (alguna guía en común, o es respuesta sin guías nuevas). "ALTA PRIORIDAD" con otras guías es otra solicitud. */
  private async findThread(m: InboxMessage, threadKey: string, guides: string[]): Promise<InboxRequest | null> {
    const cands = await this.reqRepo.find({
      where: { threadKey, carrier: m.carrier, lastMessageAt: MoreThanOrEqual(new Date(m.receivedAt.getTime() - THREAD_DAYS * DAY)) },
      order: { lastMessageAt: 'DESC' },
      take: 20,
    });
    if (!cands.length) return null;
    const all = new Set([...guides, ...guidesInText(m.textBody, m.carrier)]);
    const rows = await this.guideRepo.find({ where: { requestId: In(cands.map((c) => c.id)) }, select: ['requestId', 'trackingNumber'] });
    const shared = cands.find((c) => rows.some((r) => r.requestId === c.id && all.has(r.trackingNumber)));
    return shared ?? (isReply(m.subject) ? cands[0] : null);
  }

  // ------------------------------------------------------------------ validación

  /** Consulta FedEx (solo lectura) en lotes de 30. */
  private async askFedex(trackings: string[]): Promise<Map<string, LatestStatusResult>> {
    const list = [...new Set(trackings)];
    const out = new Map<string, LatestStatusResult>();
    for (let i = 0; i < list.length; i += 30) for (const r of await this.fedex.getLatestStatusBatch(list.slice(i, i + 30))) out.set(r.trackingNumber, r);
    return out;
  }

  /** Revisa las solicitudes abiertas; FedEx solo si toca (cada 10 min). */
  async refreshOpen(): Promise<void> {
    const open = await this.reqRepo.find({ where: { status: 'abierta' }, order: { receivedAt: 'DESC' } });
    if (!open.length) return;
    const guides = await this.guideRepo.find({ where: { requestId: In(open.map((r) => r.id)) } });
    const now = Date.now();
    const due = guides.filter((g) => {
      const r = open.find((x) => x.id === g.requestId)!;
      if (r.carrier !== 'fedex' || g.situation === 'no_se_hace') return false;
      if (!g.fedexCheckedAt && !g.fedexFailingSince) return true; // recién llegada
      // Aclarar y referencias se cierran a mano: basta la primera consulta y el botón.
      if (r.type === 'aclarar' || r.type === 'referencias' || now - +r.lastMessageAt > FEDEX_MAX_AGE_DAYS * DAY) return false;
      return !!g.fedexFailingSince || now - +g.fedexCheckedAt! >= FEDEX_EVERY_MS;
    });
    const answers = await this.askFedex(due.map((g) => g.trackingNumber));
    for (const r of open) {
      try {
        await this.refresh(r.id, { answers });
      } catch (e: any) {
        this.logger.error(`📌 [solicitudes] validar ${r.id}: ${e?.message ?? e}`);
      }
    }
  }

  /** Valida una solicitud contra el sistema y FedEx, marca prioridad y la cierra si ya no queda nada. */
  async refresh(requestId: string, o: { force?: boolean; answers?: Map<string, LatestStatusResult> } = {}): Promise<InboxRequest> {
    const req = await this.reqRepo.findOne({ where: { id: requestId } });
    if (!req) throw new NotFoundException('No se encontró esa solicitud');
    const guides = await this.guideRepo.find({ where: { requestId } });
    const [records, answers] = await Promise.all([
      this.records.records(guides.map((g) => g.trackingNumber)),
      o.answers ?? (o.force && req.carrier === 'fedex' ? this.askFedex(guides.map((g) => g.trackingNumber)) : new Map<string, LatestStatusResult>()),
    ]);
    const now = new Date();
    const currents: { g: InboxRequestGuide; current: RequestRecord | null }[] = [];
    for (const g of guides) {
      const a = answers.get(g.trackingNumber);
      if (a?.found) Object.assign(g, { fedexStatus: a.status, fedexEventAt: a.lastEvent?.date ?? null, fedexCheckedAt: a.fetchedAt, fedexFailingSince: null });
      else if (a) g.fedexFailingSince = g.fedexFailingSince ?? now;

      const recs = records.get(g.trackingNumber) ?? [];
      const { current, conflict } = pickCurrent(recs, g.chosenRecordId);
      const d = decideGuide({ type: req.type, current, conflict, fedex: g.fedexCheckedAt ? { status: g.fedexStatus, eventAt: g.fedexEventAt } : null });
      const prev = g.systemStatus;
      if (current && prev && prev !== current.status && DEX.has(current.status)) Object.assign(g, { dexAt: now, dexNotifiedAt: null });
      Object.assign(g, {
        recordId: current?.id ?? null, recordKind: current?.kind ?? null, recordsCount: recs.length, systemStatus: current?.status ?? null,
        situation: d.situation, reason: d.reason, maxPriority: isMaxPriority(req.type, d.situation),
        dispatchId: current?.dispatchOpen && !conflict ? current.dispatchId : null,
      });
      currents.push({ g, current });
      // Solo las columnas de validación: los avisos los escribe otro proceso.
      await this.guideRepo.update(g.id, {
        recordId: g.recordId, recordKind: g.recordKind, recordsCount: g.recordsCount, systemStatus: g.systemStatus, situation: g.situation, reason: g.reason,
        maxPriority: g.maxPriority, dispatchId: g.dispatchId, fedexStatus: g.fedexStatus, fedexEventAt: g.fedexEventAt, fedexCheckedAt: g.fedexCheckedAt,
        fedexFailingSince: g.fedexFailingSince, ...(g.dexAt === now ? { dexAt: g.dexAt, dexNotifiedAt: null } : {}),
      });
    }
    if (req.status === 'abierta') await this.markHigh(currents.filter((x) => x.g.maxPriority && x.current).map((x) => x.current!));

    if (req.subsidiarySource !== 'manual') await this.assignSubsidiary(req, currents.map((x) => x.current));
    req.validatedAt = now;
    if (req.status === 'abierta' && this.isDone(req, guides)) Object.assign(req, { status: 'resuelta', resolvedAt: now, resolvedById: null, resolvedNote: null });
    await this.reqRepo.update(req.id, { validatedAt: now });
    // Condicionado: mientras FedEx contestaba, una persona pudo corregir la sucursal o cerrarla.
    if (req.subsidiarySource !== 'manual')
      await this.reqRepo.query("UPDATE inbox_request SET subsidiaryId = ?, subsidiarySource = ? WHERE id = ? AND (subsidiarySource IS NULL OR subsidiarySource <> 'manual')", [req.subsidiaryId, req.subsidiarySource, req.id]);
    if (req.status === 'resuelta' && req.resolvedAt === now) await this.reqRepo.update({ id: req.id, status: 'abierta' }, { status: 'resuelta', resolvedAt: now });
    return this.reqRepo.findOneByOrFail({ id: req.id });
  }

  private async markHigh(list: RequestRecord[]): Promise<void> {
    for (const [table, kind] of [['shipment', 'shipment'], ['charge_shipment', 'charge']] as const) {
      const ids = list.filter((r) => r.kind === kind).map((r) => r.id);
      if (ids.length) await this.reqRepo.query(`UPDATE ${table} SET priority = 'alta' WHERE id IN (${ids.map(() => '?').join(',')}) AND (priority IS NULL OR priority <> 'alta')`, ids);
    }
  }

  private async assignSubsidiary(req: InboxRequest, currents: (RequestRecord | null)[]): Promise<void> {
    const msg = await this.msgRepo.findOne({ where: { id: req.inboxMessageId }, select: ['id', 'subsidiaryId', 'status'] });
    const byMail = msg?.subsidiaryId && ['detectado', 'confirmado'].includes(msg.status) ? msg.subsidiaryId : null;
    const votes = new Map<string, number>();
    for (const c of currents) if (c?.subsidiaryId) votes.set(c.subsidiaryId, (votes.get(c.subsidiaryId) ?? 0) + 1);
    const top = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const byGuides = top.length && (top.length === 1 || top[0][1] > top[1][1]) ? top[0][0] : null;
    // DHL conserva la regla de la bandeja (Bodega Obregon). En empate de guías decide una persona.
    if (req.carrier === 'dhl' && byMail) [req.subsidiaryId, req.subsidiarySource] = [byMail, 'correo'];
    else if (byGuides) [req.subsidiaryId, req.subsidiarySource] = [byGuides, 'guias'];
    else if (!top.length && byMail) [req.subsidiaryId, req.subsidiarySource] = [byMail, 'correo'];
    else [req.subsidiaryId, req.subsidiarySource] = [null, null];
  }

  private isDone(req: InboxRequest, guides: InboxRequestGuide[]): boolean {
    if (!guides.length || !['entregar', 'localizar', 'regresar'].includes(req.type)) return false;
    return guides.every((g) => g.situation === 'no_se_hace' || (req.type === 'regresar' && g.systemStatus === 'en_bodega' && !g.dispatchId));
  }

  // ------------------------------------------------------------------ acciones

  async resolve(id: string, note: string | undefined, userId: string | null): Promise<void> {
    const text = String(note ?? '').trim();
    if (!text) throw new BadRequestException('Escribe una nota de cómo se resolvió');
    await this.reqRepo.update(id, { status: 'resuelta', resolvedAt: new Date(), resolvedById: userId, resolvedNote: text.slice(0, 500) });
  }

  async reopen(id: string): Promise<void> {
    await this.reqRepo.update(id, { status: 'abierta', resolvedAt: null, resolvedById: null, resolvedNote: null, reopenedAt: new Date() });
  }

  async setSubsidiary(id: string, subsidiaryId: string): Promise<void> {
    const ok: any[] = await this.reqRepo.query('SELECT id FROM subsidiary WHERE id = ?', [subsidiaryId ?? '']);
    if (!ok.length) throw new BadRequestException('Esa sucursal no existe');
    await this.reqRepo.update(id, { subsidiaryId, subsidiarySource: 'manual' });
  }

  async setType(id: string, type: RequestType): Promise<void> {
    if (!REQUEST_TYPES.includes(type) || type === 'otro') throw new BadRequestException('Elige qué piden');
    await this.reqRepo.update(id, { type });
    await this.refresh(id);
  }

  /** Una persona dice cuál registro es el bueno (dos rutas o dos sucursales). */
  async chooseRecord(id: string, guideId: string, recordId: string): Promise<void> {
    const g = await this.guideRepo.findOne({ where: { id: guideId, requestId: id } });
    if (!g) throw new NotFoundException('No se encontró esa guía');
    const recs = (await this.records.records([g.trackingNumber])).get(g.trackingNumber) ?? [];
    if (!pickCurrent(recs).candidates.some((r) => r.id === recordId)) throw new BadRequestException('Ese registro es de un viaje anterior o ya no existe');
    await this.guideRepo.update(g.id, { chosenRecordId: recordId });
    await this.refresh(id);
  }

  // ------------------------------------------------------------------ consultas

  canSee(r: { subsidiaryId: string | null }, scope: Scope): boolean {
    return scope === null || (!!r.subsidiaryId && scope.includes(r.subsidiaryId));
  }

  async assertCanSee(id: string, scope: Scope): Promise<InboxRequest> {
    const r = await this.reqRepo.findOne({ where: { id } });
    if (!r || !this.canSee(r, scope)) throw new NotFoundException('No se encontró esa solicitud');
    return r;
  }

  async list(f: { view?: string; subsidiaryId?: string; carrier?: string; from?: string; to?: string }, scope: Scope) {
    const base = () => {
      const qb = this.reqRepo.createQueryBuilder('r').where('1 = 1');
      if (scope !== null) qb.andWhere(scope.length ? 'r.subsidiaryId IN (:...scope)' : '1 = 0', { scope });
      // Las que aún no tienen sucursal salen siempre a quien ve todas: si no, nadie las confirmaría.
      if (f.subsidiaryId) qb.andWhere(scope === null ? '(r.subsidiaryId = :sid OR r.subsidiaryId IS NULL)' : 'r.subsidiaryId = :sid', { sid: f.subsidiaryId });
      if (f.carrier === 'fedex' || f.carrier === 'dhl') qb.andWhere('r.carrier = :c', { c: f.carrier });
      return qb;
    };
    // Las abiertas se ven todas, sin importar la fecha: una pendiente vieja no debe esconderse.
    const dated = (qb: ReturnType<typeof base>) => {
      if (f.from) qb.andWhere('r.receivedAt >= :from', { from: new Date(`${f.from}T07:00:00.000Z`) });
      if (f.to) qb.andWhere('r.receivedAt < :to', { to: new Date(new Date(`${f.to}T07:00:00.000Z`).getTime() + DAY) });
      return qb;
    };
    const open = () => base().andWhere("r.status = 'abierta'");
    const pending = () => open().andWhere('r.firstAnsweredAt IS NULL');
    const answered = () => open().andWhere('r.firstAnsweredAt IS NOT NULL');
    const done = () => dated(base()).andWhere("r.status = 'resuelta'");
    const [porResponder, respondidas, resueltas] = await Promise.all([pending().getCount(), answered().getCount(), done().getCount()]);
    const qb = f.view === 'resueltas' ? done() : f.view === 'todas' ? dated(base()) : f.view === 'respondidas' ? answered() : pending();
    const rows = await qb.orderBy('r.lastMessageAt', 'DESC').take(500).getMany();
    const guides = rows.length ? await this.guideRepo.find({ where: { requestId: In(rows.map((r) => r.id)) } }) : [];
    const names = await this.subsidiaryNames(rows.map((r) => r.subsidiaryId));
    const dispatchIds = [...new Set(guides.map((g) => g.dispatchId).filter((x): x is string => !!x))];
    const live = new Set<string>(
      dispatchIds.length
        ? (await this.reqRepo.query(`SELECT id FROM package_dispatch WHERE id IN (${dispatchIds.map(() => '?').join(',')}) AND createdAt >= ?`, [...dispatchIds, staleBefore()])).map((d: any) => d.id)
        : [],
    );
    return {
      counts: { porResponder, respondidas, resueltas },
      items: rows.map((r) => {
        const gs = guides.filter((g) => g.requestId === r.id);
        const n = (s: string) => gs.filter((g) => g.situation === s).length;
        return {
          id: r.id, inboxMessageId: r.inboxMessageId, carrier: r.carrier, subject: r.subject, fromAddress: r.fromAddress, fromName: r.fromName, type: r.type,
          subsidiaryId: r.subsidiaryId, subsidiaryName: r.subsidiaryId ? names.get(r.subsidiaryId) ?? null : null, receivedAt: r.receivedAt,
          lastMessageAt: r.lastMessageAt, deadlineAt: r.deadlineAt, status: r.status,
          answerState: answerState(r), answeredAt: r.answeredAt, answeredByName: r.answeredByName, inTime: answeredInTime(r), managerNotifiedAt: r.managerNotifiedAt, managerError: r.managerError,
          trackings: gs.map((g) => g.trackingNumber),
          guides: { total: gs.length, atender: n('atender'), revisar: n('revisar'), noSeHace: n('no_se_hace'), enRuta: gs.filter((g) => g.dispatchId && live.has(g.dispatchId) && g.situation === 'atender').length },
          driversNotified: gs.filter((g) => g.driverNotifiedAt).length,
          driverErrors: gs.filter((g) => g.driverError && !g.driverNotifiedAt).length,
        };
      }),
    };
  }

  private async subsidiaryNames(ids: (string | null)[]): Promise<Map<string, string>> {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    if (!list.length) return new Map();
    const rows: any[] = await this.reqRepo.query(`SELECT id, name FROM subsidiary WHERE id IN (${list.map(() => '?').join(',')})`, list);
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  async detail(id: string, scope: Scope) {
    const r = await this.assertCanSee(id, scope);
    const [guides, msgs, answers, settings] = await Promise.all([
      this.guideRepo.find({ where: { requestId: id }, order: { createdAt: 'ASC', trackingNumber: 'ASC' } }),
      this.msgRepo.find({ where: { requestId: id }, select: ['id', 'subject', 'fromAddress', 'fromName', 'receivedAt', 'textTop'], order: { receivedAt: 'DESC' } }),
      this.answerRepo.find({ where: { requestId: id } }),
      this.getSettings(),
    ]);
    const mailIds = answers.map((a) => a.inboxMessageId).filter((x): x is string => !!x);
    const replies = mailIds.length ? await this.msgRepo.find({ where: { id: In(mailIds) }, select: ['id', 'textTop'] }) : [];
    const [recs, names, by, sends] = await Promise.all([
      this.records.records(guides.map((g) => g.trackingNumber)),
      this.subsidiaryNames([r.subsidiaryId]),
      r.resolvedById ? this.reqRepo.query("SELECT TRIM(CONCAT(COALESCE(name,''),' ',COALESCE(lastName,''))) AS n FROM `user` WHERE id = ?", [r.resolvedById]) : [],
      this.reqRepo.query(
        `SELECT id, createdAt, channel, recipientName, title, body, status, error FROM correo_send_log
         WHERE origin = 'solicitud' AND inboxMessageId = ? ORDER BY createdAt DESC LIMIT 100`, [r.inboxMessageId]),
    ]);
    return {
      request: { ...r, managerDelivered: undefined, subsidiaryName: r.subsidiaryId ? names.get(r.subsidiaryId) ?? null : null, resolvedByName: by[0]?.n ?? null, answerState: answerState(r), inTime: answeredInTime(r), autoCloseAt: autoCloseAt(r, settings.autoCloseDays) },
      conversation: [
        ...msgs.map((m) => ({ id: m.id, own: false, manual: false, from: m.fromName || m.fromAddress, at: m.receivedAt, text: m.textTop })),
        ...answers.map((a) => ({ id: a.id, own: true, manual: !a.inboxMessageId, from: a.byName, at: a.answeredAt, text: a.note ?? replies.find((x) => x.id === a.inboxMessageId)?.textTop ?? null })),
      ].sort((a, b) => +a.at - +b.at),
      sends,
      guides: guides.map((g) => {
        const list = recs.get(g.trackingNumber) ?? [];
        const { candidates } = pickCurrent(list, g.chosenRecordId);
        const cur = list.find((x) => x.id === g.recordId) ?? null;
        return {
          ...g,
          recipientName: cur?.recipientName ?? null, recipientAddress: cur?.recipientAddress ?? null, recipientZip: cur?.recipientZip ?? null,
          recipientPhone: cur?.recipientPhone ?? null, commitDateTime: cur?.commitDateTime ?? null, dispatch: g.dispatchId ? cur?.dispatch ?? null : null,
          differs: !!g.fedexStatus && !!g.systemStatus && stopReason(g.fedexStatus) !== stopReason(g.systemStatus),
          records: [...list].sort((a, b) => +b.createdAt - +a.createdAt).map((x) => ({
            id: x.id, kind: x.kind, status: x.status, createdAt: x.createdAt, subsidiaryName: x.subsidiaryName, routeName: x.dispatch?.routeName ?? null,
            routeDay: x.dispatch?.day ?? null, routeOpen: x.dispatchOpen, drivers: x.dispatch?.drivers.map((d) => d.name) ?? [],
            current: x.id === g.recordId, selectable: candidates.some((c) => c.id === x.id),
          })),
        };
      }),
    };
  }

  /** Excel con TODAS las guías, también las que no se hacen y por qué. */
  async excel(id: string): Promise<{ filename: string; buffer: Buffer }> {
    const { request: r, guides } = await this.detail(id, null);
    const sit = { atender: 'Se atiende', revisar: 'Por revisar', no_se_hace: 'No se hace' };
    const human = (s: string | null) => (s ? s.replace(/_/g, ' ') : '');
    const buffer = await buildRequestExcel(
      guides.map((g) => ({
        guia: g.trackingNumber, situacion: sit[g.situation], motivo: g.reason, piden: TYPE_LABEL[r.type], sucursal: r.subsidiaryName,
        estatusSistema: human(g.systemStatus) || 'No está en el sistema',
        estatusFedex: r.carrier === 'dhl' ? 'No aplica (DHL)' : g.fedexFailingSince ? `FedEx sin respuesta${g.fedexStatus ? ` (antes: ${human(g.fedexStatus)})` : ''}` : human(g.fedexStatus),
        registros: g.recordsCount, ruta: g.dispatch?.routeName, chofer: g.dispatch?.drivers.map((d) => d.name).join(', '),
        telChofer: g.dispatch?.drivers.map((d) => d.phone).filter(Boolean).join(', '), vehiculo: g.dispatch?.vehicle,
        avisado: g.driverNotifiedAt ? formatDeadline(g.driverNotifiedAt) : 'No', destinatario: g.recipientName, direccion: g.recipientAddress, cp: g.recipientZip,
        telCliente: g.recipientPhone, vence: g.commitDateTime ? formatDeadline(g.commitDateTime) : '', limite: r.deadlineAt ? formatDeadline(r.deadlineAt) : '',
      })),
    );
    return { filename: `solicitud-${r.receivedAt.toISOString().slice(0, 10)}-${r.id.slice(0, 8)}.xlsx`, buffer };
  }
}
