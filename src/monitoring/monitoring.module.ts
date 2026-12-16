import { Module } from '@nestjs/common';
import { MonitoringService } from './monitoring.service';
import { MonitoringController } from './monitoring.controller';
import { MonitoringLiveV2Controller } from './live-v2/monitoring-live-v2.controller';
import { MonitoringLiveV2Service } from './live-v2/monitoring-live-v2.service';
import { FedexService } from 'src/shipments/fedex.service';
import { MailService } from 'src/mail/mail.service';
import { PackageDispatchService } from 'src/package-dispatch/package-dispatch.service';
import { ShipmentsService } from 'src/shipments/shipments.service';
import { ConsolidatedService } from 'src/consolidated/consolidated.service';
import { PackageDispatch } from 'src/entities/package-dispatch.entity';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Shipment, ChargeShipment, Consolidated, Subsidiary, Devolution, Income, Charge, ShipmentStatus, MonitoringContactLog } from 'src/entities';
import { RouteClosure } from 'src/entities/route-closure.entity';
import { ForPickUp } from 'src/entities/for-pick-up.entity';
import { SubsidiariesService } from 'src/subsidiaries/subsidiaries.service';
import { UnloadingService } from 'src/unloading/unloading.service';
import { Unloading } from 'src/entities/unloading.entity';
import { InventoriesService } from 'src/inventories/inventories.service';
import { Inventory } from 'src/entities/inventory.entity';
import { PackageDispatchHistory } from 'src/entities/package-dispatch-history.entity';
import { DhlService } from 'src/shipments/dhl.service';
import { GeocodeModule } from 'src/geocode/geocode.module';
import { DocumentsModule } from 'src/documents/documents.module';
import { EmailLogModule } from 'src/email-log/email-log.module';
import { HolidaysModule } from 'src/holidays/holidays.module';


@Module({
  imports: [
    TypeOrmModule.forFeature([Shipment, ChargeShipment, Consolidated, Subsidiary, PackageDispatch, Devolution, RouteClosure, Income, Charge, ShipmentStatus, ForPickUp, Unloading, Inventory, PackageDispatchHistory, MonitoringContactLog]),
    GeocodeModule,
    DocumentsModule,
    EmailLogModule,
    HolidaysModule,
  ],
  controllers: [MonitoringController, MonitoringLiveV2Controller],
  providers: [
    MonitoringService,
    MonitoringLiveV2Service,
    FedexService, 
    SubsidiariesService, 
    DhlService, 
    MailService, 
    PackageDispatchService, 
    ShipmentsService, 
    ConsolidatedService,
    UnloadingService,
    InventoriesService
  ],
})
export class MonitoringModule {}
