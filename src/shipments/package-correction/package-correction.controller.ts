import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';

import { SuperAdminGuard } from 'src/audit/super-admin.guard';
import { PackageCorrectionService } from './package-correction.service';

/** multipart manda strings: "true"/"1"/"on" cuentan como verdadero. */
function toBool(v: unknown): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'on' || s === 'yes';
}

/**
 * Corrección de paquetes mal subidos, acotada a un consolidado. SOLO superadmin
 * (el acceso vive en un ícono del header para ese rol). Reutiliza el reconocedor
 * de columnas de FedEx para rellenar las columnas que quedaron vacías/placeholder.
 */
@ApiTags('shipments')
@UseGuards(SuperAdminGuard)
@Controller('shipments/correction')
export class PackageCorrectionController {
  constructor(private readonly service: PackageCorrectionService) {}

  @Get('by-cons')
  @ApiOperation({ summary: 'Paquetes de un consolidado + campos faltantes (superadmin)' })
  getByCons(
    @Query('subsidiaryId') subsidiaryId: string,
    @Query('consNumber') consNumber: string,
  ) {
    return this.service.getByCons(subsidiaryId, consNumber);
  }

  @Post('preview')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({ summary: 'Vista previa del diff al re-subir el Excel (no persiste)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        subsidiaryId: { type: 'string' },
        consNumber: { type: 'string' },
        overwrite: { type: 'boolean' },
      },
    },
  })
  preview(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { subsidiaryId: string; consNumber: string; overwrite?: string },
  ) {
    return this.service.preview(file, body.subsidiaryId, body.consNumber, toBool(body.overwrite));
  }

  @Post('apply')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({ summary: 'Aplica el diff: actualiza solo las columnas detectadas' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        subsidiaryId: { type: 'string' },
        consNumber: { type: 'string' },
        overwrite: { type: 'boolean' },
      },
    },
  })
  apply(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { subsidiaryId: string; consNumber: string; overwrite?: string },
  ) {
    return this.service.apply(file, body.subsidiaryId, body.consNumber, toBool(body.overwrite));
  }
}
