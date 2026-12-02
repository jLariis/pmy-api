import { Module } from '@nestjs/common';
import { ShipmentsController } from './shipments.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Shipment } from '../entities/shipment.entity';
import { ShipmentsService } from './shipments.service';
import { FedexService } from './fedex.service';
import { TrackingModule } from 'src/tracking/tracking.module';
import { SubsidiariesService } from 'src/subsidiaries/subsidiaries.service';
import { Income, ShipmentStatus, Subsidiary, Charge, ChargeShipment, Consolidated, ImportJob } from 'src/entities';
import { ConsolidatedService } from 'src/consolidated/consolidated.service';
import { MailService } from 'src/mail/mail.service';
import { ForPickUp } from 'src/entities/for-pick-up.entity';
import { PackageDispatch } from 'src/entities/package-dispatch.entity';
import { Unloading } from 'src/entities/unloading.entity';
import { DhlService } from './dhl.service';
import { DocumentsModule } from 'src/documents/documents.module';
import { HolidaysModule } from 'src/holidays/holidays.module';
import { ImportFilesModule } from 'src/import-files/import-files.module';
import { ImportJobsController } from './import-jobs.controller';
import { ImportJobsService } from './import-jobs.service';
import { ImportJobsWorker } from './import-jobs.worker';
import { PackageCorrectionController } from './package-correction/package-correction.controller';
import { PackageCorrectionService } from './package-correction/package-correction.service';

@Module({
  controllers: [ShipmentsController, ImportJobsController, PackageCorrectionController],
  imports: [TypeOrmModule.forFeature([Shipment, ShipmentStatus, Subsidiary, Income, Charge, ChargeShipment, Consolidated, ForPickUp, PackageDispatch, Unloading, ImportJob]), TrackingModule, DocumentsModule, HolidaysModule, ImportFilesModule],
  providers: [ShipmentsService, FedexService, DhlService, SubsidiariesService, ConsolidatedService, MailService, ImportJobsService, ImportJobsWorker, PackageCorrectionService],
  exports: [ShipmentsService],
})
export class ShipmentsModule { }
