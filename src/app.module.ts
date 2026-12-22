import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { config } from './config/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseConfig } from './config/db/database.config';
import { UsersModule } from './users/users.module';
import { Logger } from 'winston';
import { ScheduleModule } from '@nestjs/schedule';
import { ShipmentsModule } from './shipments/shipments.module';
import { PackageDossierModule } from './package-dossier/package-dossier.module';
import { SubsidiariesModule } from './subsidiaries/subsidiaries.module';
import { IncomeModule } from './income/income.module';
import { CollectionModule } from './collections/collections.module';
import { ExpensesModule } from './expenses/expenses.module';
import { ExpenseCategoriesModule } from './expense-categories/expense-categories.module';
import { ConsolidatedModule } from './consolidated/consolidated.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { MailerModule } from '@nestjs-modules/mailer';
import { DevolutionsModule } from './devolutions/devolutions.module';
import { ReturningModule } from './returning/returning.module';
import { FedexStatusModule } from './fedex-status/fedex-status.module';
import { DriversModule } from './drivers/drivers.module';
import { RoutesModule } from './routes/routes.module';
import { RouteCoverageModule } from './route-coverage/route-coverage.module';
import { VehiclesModule } from './vehicles/vehicles.module';
import { PackageDispatchModule } from './package-dispatch/package-dispatch.module';
import { UnloadingModule } from './unloading/unloading.module';
import { RouteclosureModule } from './routeclosure/routeclosure.module';
import { InventoriesModule } from './inventories/inventories.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { PickUpModule } from './pick-up/pick-up.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { GuacamoleModule } from './guacamole/guacamole.module';
import { ResportsModule } from './resports/resports.module';
import { WarehouseModule } from './warehouse/warehouse.module';
import { TransferModule } from './transfer/transfer.module';
import { PackageTransferModule } from './package-transfer/package-transfer.module';
import { ZoneModule } from './zone/zone.module';
import { AuditModule } from './audit/audit.module';
import { NotificationsModule } from './notifications/notifications.module';
import { RbacModule } from './rbac/rbac.module';
import { CompanySettingsModule } from './company-settings/company-settings.module';
import { ChargeRulesModule } from './charge-rules/charge-rules.module';
import { HolidaysModule } from './holidays/holidays.module';
import { WhatsappSettingsModule } from './whatsapp-settings/whatsapp-settings.module';
import { WhatsappGatewayModule } from './whatsapp-gateway/whatsapp-gateway.module';
import { WhatsappTemplatesModule } from './whatsapp-templates/whatsapp-templates.module';
import { CatalogModule } from './catalog/catalog.module';
import { GeocodeModule } from './geocode/geocode.module';
import { ServerStatsModule } from './server-stats/server-stats.module';
import { DeployModule } from './deploy/deploy.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { SupportModule } from './support/support.module';
import { DocumentsModule } from './documents/documents.module';
import { TrackingSyncModule } from './tracking-sync/tracking-sync.module';
import { ImportFilesModule } from './import-files/import-files.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { PackageDeletionModule } from './package-deletion/package-deletion.module';
import { ConsolidadorModule } from './consolidador/consolidador.module';
import { InboxModule } from './inbox/inbox.module';
import { InboxRequestsModule } from './inbox-requests/inbox-requests.module';
import { OpsAlertsModule } from './ops-alerts/ops-alerts.module';
import { DailyTasksModule } from './daily-tasks/daily-tasks.module';

@Module({
  imports: [
    AuthModule,
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      load: [config]
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useClass: DatabaseConfig
    }),
    MailerModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        transport: {
          host: configService.get<string>('EMAIL_SERVICE_HOST'),
          port: parseInt(configService.get<string>('EMAIL_SERVICE_PORT') ?? '465'),
          secure: configService.get<string>('EMAIL_SERVICE_SECURE') === 'true',
          auth: {
            user: configService.get<string>('EMAIL_SERVICE_EMAIL'),
            pass: configService.get<string>('EMAIL_SERVICE_PASSWORD'),
          },
        },
        defaults: {
          from: `"PMY App" <${configService.get<string>('EMAIL_SERVICE_EMAIL')}>`,
        },
      }),
      inject: [ConfigService],
    }),
    UsersModule,
    ShipmentsModule,
    PackageDossierModule,
    SubsidiariesModule,
    IncomeModule,
    CollectionModule,
    ExpensesModule,
    ExpenseCategoriesModule,
    ConsolidatedModule,
    DashboardModule,
    DevolutionsModule,
    DriversModule,
    RoutesModule,
    RouteCoverageModule,
    VehiclesModule,
    PackageDispatchModule,
    UnloadingModule,
    RouteclosureModule,
    InventoriesModule,
    MonitoringModule,
    PickUpModule,
    PackageTransferModule,
    ResportsModule,
    WarehouseModule,
    TransferModule,
    ZoneModule,
    AuditModule,
    NotificationsModule,
    RbacModule,
    CompanySettingsModule,
    ChargeRulesModule,
    HolidaysModule,
    WhatsappSettingsModule,
    WhatsappGatewayModule,
    WhatsappTemplatesModule,
    CatalogModule,
    GeocodeModule,
    ServerStatsModule,
    DeployModule,
    MaintenanceModule,
    GuacamoleModule,
    SupportModule,
    DocumentsModule,
    ReturningModule,
    FedexStatusModule,
    TrackingSyncModule,
    ImportFilesModule,
    ApprovalsModule,
    PackageDeletionModule,
    ConsolidadorModule,
    InboxModule,
    InboxRequestsModule,
    OpsAlertsModule,
    DailyTasksModule,
  ],
  controllers: [AppController],
  providers: [
    Logger,
    AppService,
    { provide: 'APP_GUARD', useClass: JwtAuthGuard },
  ],
})
export class AppModule {}
