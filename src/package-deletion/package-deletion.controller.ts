import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { NoAudit } from 'src/audit/audit.decorator';
import { SuperAdminGuard } from 'src/audit/super-admin.guard';
import { PackageDeletionService } from './package-deletion.service';
import { ConsolidatedDeletionService } from './consolidated-deletion.service';
import type { DevolutionResolution } from './consolidated-deletion.rules';
import { PackageType } from './package-deletion.rules';

/** "Eliminar paquetes": SOLO superadmin (la autenticación la aplica el JwtAuthGuard global). */
@ApiTags('package-deletion')
@UseGuards(SuperAdminGuard)
@Controller('package-deletion')
export class PackageDeletionController {
  constructor(
    private readonly service: PackageDeletionService,
    private readonly consolidated: ConsolidatedDeletionService,
  ) {}

  private actor(req: any) {
    return { userId: req.user?.userId, name: req.user?.name, role: req.user?.role };
  }

  // La búsqueda no cambia nada: no va a la auditoría (es POST solo por el tamaño de la lista).
  @NoAudit()
  @Post('preview')
  @ApiOperation({ summary: 'Busca paquetes / guías de carga por guía con todo lo que depende de ellos (no borra)' })
  preview(@Body() body: { trackingNumbers: string | string[]; type?: PackageType | 'all'; subsidiaryId?: string | null }) {
    return this.service.preview(body ?? ({} as any));
  }

  // El servicio deja su propio renglón por guía (y avisa); el genérico del interceptor sería ruido.
  @NoAudit()
  @Post('execute')
  @ApiOperation({ summary: 'Elimina los registros elegidos (una transacción por registro) y los respalda' })
  execute(@Body() body: { items: { type: PackageType; id: string }[]; reason: string }, @Req() req: any) {
    return this.service.execute(body ?? ({} as any), this.actor(req));
  }

  @Get('consolidated/inactive/count')
  @ApiOperation({ summary: 'Cuántos consolidados dados de baja siguen en la base (para el contador del botón)' })
  inactiveConsolidatedCount() {
    return this.consolidated.inactiveCount();
  }

  @Get('consolidated/inactive')
  @ApiOperation({ summary: 'Consolidados dados de baja (active = 0) que siguen en la base, con lo que pasaría al purgarlos' })
  inactiveConsolidated() {
    return this.consolidated.inactive();
  }

  // El servicio deja su renglón por consolidado (y avisa); el genérico del interceptor sería ruido.
  @NoAudit()
  @Post('consolidated/purge')
  @ApiOperation({ summary: 'Borra definitivamente consolidados dados de baja (con respaldo en el historial)' })
  purgeConsolidated(@Body() body: { ids: string[]; reason: string; devolutions?: Record<string, DevolutionResolution> }, @Req() req: any) {
    return this.consolidated.purge(body ?? ({} as any), this.actor(req));
  }

  @Get('history')
  @ApiOperation({ summary: 'Historial de eliminaciones (sin snapshot)' })
  history(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
    @Query('type') type?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.history({ from, to, q, type, page: Number(page), limit: Number(limit) });
  }

  @Get('history/:id')
  @ApiOperation({ summary: 'Un registro del historial con los datos guardados (snapshot)' })
  historyItem(@Param('id') id: string) {
    return this.service.historyItem(id);
  }
}
