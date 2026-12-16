import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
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

  /** Feed de actividad (entregas y DEX); con `since` regresa solo lo nuevo. */
  @Get('events')
  events(@Query('subsidiaryId') subsidiaryId: string, @Query('date') date?: string, @Query('since') since?: string) {
    if (!subsidiaryId) throw new BadRequestException('subsidiaryId es requerido');
    return this.service.getEvents(subsidiaryId, checkDate(date), since);
  }
}
