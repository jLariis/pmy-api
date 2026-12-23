import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { NoAudit } from 'src/audit/audit.decorator';
import { RequirePermission } from 'src/auth/decorators/require-permission.decorator';
import { PermissionsGuard } from 'src/auth/guards/permissions.guard';
import { GuideStatusService } from './guide-status.service';
import { PackageDossierService } from './package-dossier.service';

@ApiTags('package-dossier')
@ApiBearerAuth()
@Controller('package-dossier')
export class PackageDossierController {
  constructor(
    private readonly service: PackageDossierService,
    private readonly guideStatus: GuideStatusService,
  ) {}

  /** Reporte "Estatus de guías": una fila por guía de la lista pegada (solo lectura, no llama a FedEx/DHL). */
  @Post('status-report')
  @HttpCode(200)
  @NoAudit()
  @UseGuards(PermissionsGuard)
  @RequirePermission('reportes.estatusguias')
  @ApiOperation({ summary: 'Último estatus, sucursal y responsables de una lista de guías FedEx/DHL' })
  getStatusReport(@Body() body: { trackingNumbers?: string[] }) {
    return this.guideStatus.getReport(body?.trackingNumbers);
  }

  /** Expediente completo de una guía FedEx/DHL o JD de pieza DHL (solo lectura). */
  @Get(':query')
  @ApiOperation({ summary: 'Expediente de una guía: registros, movimientos internos e historial FedEx/DHL' })
  async getDossier(@Param('query') query: string) {
    if (!query || query.trim().length < 5) {
      throw new BadRequestException('Escribe al menos 5 caracteres de la guía.');
    }
    return this.service.getDossier(query);
  }
}
