import { Injectable, Logger, Module } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InboxAttachment } from '../entities/inbox-attachment.entity';
import { InboxConsolidation } from '../entities/inbox-consolidation.entity';
import { InboxMessage } from '../entities/inbox-message.entity';
import { InboxRequest, InboxRequestAnswer, InboxRequestGuide, InboxRequestSettings } from '../entities/inbox-request.entity';
import { OpsAlertSubsidiary } from '../entities/ops-alert.entity';
import { WhatsappTemplate } from '../entities/whatsapp-template.entity';
import { FedexStatusModule } from '../fedex-status/fedex-status.module';
import { OpsAlertsModule } from '../ops-alerts/ops-alerts.module';
import { InboxRequestsController } from './inbox-requests.controller';
import { InboxRequestsService } from './inbox-requests.service';
import { RequestNotifyService } from './request-notify.service';
import { RequestRecordsService } from './request-records.service';

/** Cada 2 minutos: correos nuevos → solicitudes, validación de las abiertas y avisos pendientes. */
@Injectable()
export class InboxRequestsCron {
  private readonly logger = new Logger(InboxRequestsCron.name);
  private running = false;

  constructor(private readonly requests: InboxRequestsService, private readonly notify: RequestNotifyService) {}

  @Cron('45 */2 * * * *', { timeZone: 'America/Hermosillo' })
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.requests.syncNew();
      await this.requests.syncAnswers();
      await this.requests.closeAnswered();
      await this.requests.refreshOpen();
      await this.notify.runPending();
    } catch (e: any) {
      this.logger.error(`📌 [solicitudes] ${e?.message ?? e}`);
    } finally {
      this.running = false;
    }
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([InboxRequest, InboxRequestAnswer, InboxRequestGuide, InboxRequestSettings, InboxMessage, InboxAttachment, InboxConsolidation, OpsAlertSubsidiary, WhatsappTemplate]),
    FedexStatusModule,
    OpsAlertsModule,
  ],
  controllers: [InboxRequestsController],
  providers: [InboxRequestsService, RequestRecordsService, RequestNotifyService, InboxRequestsCron],
})
export class InboxRequestsModule {}
