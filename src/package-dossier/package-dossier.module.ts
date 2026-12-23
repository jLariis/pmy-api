import { Module } from '@nestjs/common';
import { PackageDossierController } from './package-dossier.controller';
import { PackageDossierService } from './package-dossier.service';
import { GuideStatusService } from './guide-status.service';

@Module({
  controllers: [PackageDossierController],
  providers: [PackageDossierService, GuideStatusService],
})
export class PackageDossierModule {}
