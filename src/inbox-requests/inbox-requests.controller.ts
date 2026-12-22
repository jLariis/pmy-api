import { Body, Controller, ForbiddenException, Get, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { RequirePermission } from 'src/auth/decorators/require-permission.decorator';
import { PermissionsGuard } from 'src/auth/guards/permissions.guard';
import { LEGACY_ROLE_MAP } from 'src/auth/rbac/permission-catalog';
import { InboxRequestSettings } from '../entities/inbox-request.entity';
import { InboxRequestsService, Scope } from './inbox-requests.service';
import { RequestNotifyService } from './request-notify.service';
import { RequestType } from './request-rules.util';

/** Solicitudes de la Bandeja: correos sin consolidado que piden algo sobre guías concretas. */
@ApiTags('inbox-requests')
@ApiBearerAuth()
@Controller('inbox-requests')
@UseGuards(PermissionsGuard)
@RequirePermission('correo.bandeja')
export class InboxRequestsController {
  constructor(private readonly requests: InboxRequestsService, private readonly notify: RequestNotifyService) {}

  private scope(req: any): Scope {
    if (LEGACY_ROLE_MAP[String(req?.user?.role ?? '').toLowerCase()] === 'superadmin') return null;
    return (req?.user?.subsidiaryIds as string[] | undefined) ?? [];
  }

  @Get()
  @ApiOperation({ summary: 'Lista (por_responder, respondidas, resueltas o todas)' })
  list(@Query() q: { view?: string; subsidiaryId?: string; carrier?: string; from?: string; to?: string }, @Req() req: any) {
    return this.requests.list(q, this.scope(req));
  }

  @RequirePermission('correo.configurar')
  @Get('settings')
  settings() {
    return this.requests.getSettings();
  }

  @RequirePermission('correo.configurar')
  @Put('settings')
  @ApiOperation({ summary: 'Avisos automáticos, palabras que clasifican y remitentes autorizados' })
  updateSettings(@Body() body: Partial<InboxRequestSettings>) {
    return this.requests.updateSettings(body ?? {});
  }

  @Get(':id')
  detail(@Param('id') id: string, @Req() req: any) {
    return this.requests.detail(id, this.scope(req));
  }

  @Post(':id/validate')
  @ApiOperation({ summary: 'Validar de nuevo contra el sistema y FedEx' })
  async validate(@Param('id') id: string, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    await this.requests.refresh(id, { force: true });
    return this.requests.detail(id, null);
  }

  @RequirePermission('correo.avisar')
  @Post(':id/notify')
  @ApiOperation({ summary: 'Avisar ahora por WhatsApp a choferes y encargados' })
  async notifyNow(@Param('id') id: string, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    return this.notify.run(id, { manual: { userId: req?.user?.userId ?? null, name: req?.user?.name ?? null } });
  }

  @RequirePermission('correo.subir')
  @Post(':id/resolve')
  async resolve(@Param('id') id: string, @Body() body: { note?: string }, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    await this.requests.resolve(id, body?.note, req?.user?.userId ?? null);
    return { ok: true };
  }

  @RequirePermission('correo.subir')
  @Post(':id/answered')
  @ApiOperation({ summary: 'Marcar respondida: se contestó por teléfono, WhatsApp u otro correo' })
  async answered(@Param('id') id: string, @Body() body: { note?: string }, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    await this.requests.markAnswered(id, body?.note, [req?.user?.name, req?.user?.lastName].filter(Boolean).join(' ') || null);
    return { ok: true };
  }

  @RequirePermission('correo.subir')
  @Post(':id/reopen')
  async reopen(@Param('id') id: string, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    await this.requests.reopen(id);
    return { ok: true };
  }

  @RequirePermission('correo.subir')
  @Post(':id/subsidiary')
  async subsidiary(@Param('id') id: string, @Body() body: { subsidiaryId: string }, @Req() req: any) {
    const scope = this.scope(req);
    await this.requests.assertCanSee(id, scope);
    if (scope !== null && !scope.includes(body?.subsidiaryId)) throw new ForbiddenException('No puedes asignar solicitudes a esa sucursal');
    await this.requests.setSubsidiary(id, body?.subsidiaryId);
    return { ok: true };
  }

  @RequirePermission('correo.subir')
  @Post(':id/type')
  async type(@Param('id') id: string, @Body() body: { type: RequestType }, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    await this.requests.setType(id, body?.type);
    return { ok: true };
  }

  @RequirePermission('correo.subir')
  @Post(':id/guides/:guideId/record')
  @ApiOperation({ summary: 'Elegir cuál registro es el vigente cuando la guía está repetida' })
  async record(@Param('id') id: string, @Param('guideId') guideId: string, @Body() body: { recordId: string }, @Req() req: any) {
    await this.requests.assertCanSee(id, this.scope(req));
    await this.requests.chooseRecord(id, guideId, body?.recordId);
    return { ok: true };
  }

  @Get(':id/excel')
  async excel(@Param('id') id: string, @Req() req: any, @Res() res: Response) {
    await this.requests.assertCanSee(id, this.scope(req));
    const f = await this.requests.excel(id);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
}
