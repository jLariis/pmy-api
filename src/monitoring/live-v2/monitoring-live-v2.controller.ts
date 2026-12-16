import { BadRequestException, Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { DateTime } from 'luxon';
import { SuperAdminGuard } from 'src/audit/super-admin.guard';
import { MonitoringLiveV2Service } from './monitoring-live-v2.service';

const todayHmo = () => DateTime.now().setZone('America/Hermosillo').toISODate()!;
const checkDate = (date?: string) => {
  if (!date) return todayHmo();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('date debe ser YYYY-MM-DD');
  return date;
};

/**
 * Monitoreo en vivo v2 (torre de control + carriles).
 * POR AHORA SOLO SUPERADMIN: el guard rechaza cualquier otro rol aunque tenga
 * asignado el permiso `monitoreoEnVivo` (ese permiso solo controla el menú).
 */
@ApiTags('monitoring')
@Controller('monitoring/live-v2')
@UseGuards(SuperAdminGuard)
export class MonitoringLiveV2Controller {
  constructor(private readonly service: MonitoringLiveV2Service) {}

  /** Todas las rutas del día de la sucursal con paradas, guías, coordenadas, fase y cierre estimado. */
  @Get('board')
  board(@Query('subsidiaryId') subsidiaryId: string, @Query('date') date?: string) {
    if (!subsidiaryId) throw new BadRequestException('subsidiaryId es requerido');
    return this.service.getBoard(subsidiaryId, checkDate(date));
  }

  /**
   * Registra un contacto (llamada o WhatsApp) al chofer o a un cliente. La llamada /
   * el mensaje los hace la persona desde su teléfono; aquí solo queda el registro.
   */
  @Post('contacts')
  contact(@Body() body: any, @Req() req: any) {
    const b = body ?? {};
    const UUID = /^[0-9a-f-]{36}$/i;
    if (!UUID.test(String(b.dispatchId ?? ''))) throw new BadRequestException('dispatchId inválido');
    if (b.subsidiaryId != null && !UUID.test(String(b.subsidiaryId))) throw new BadRequestException('subsidiaryId inválido');
    if (!['driver', 'customer'].includes(b.targetType)) throw new BadRequestException('targetType debe ser driver o customer');
    if (!['call', 'whatsapp'].includes(b.channel)) throw new BadRequestException('channel debe ser call o whatsapp');
    if (!String(b.targetName ?? '').trim()) throw new BadRequestException('targetName es requerido');
    if (String(b.phone ?? '').replace(/\D/g, '').length < 7) throw new BadRequestException('phone inválido');
    return this.service.createContact(b, { userId: req.user?.userId, name: req.user?.name });
  }

  /** Feed de actividad (entregas, DEX y contactos registrados); con `since` regresa solo lo nuevo. */
  @Get('events')
  events(@Query('subsidiaryId') subsidiaryId: string, @Query('date') date?: string, @Query('since') since?: string) {
    if (!subsidiaryId) throw new BadRequestException('subsidiaryId es requerido');
    return this.service.getEvents(subsidiaryId, checkDate(date), since);
  }
}
