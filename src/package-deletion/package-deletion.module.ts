import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PackageDeletionLog } from 'src/entities/package-deletion-log.entity';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { PackageDeletionController } from './package-deletion.controller';
import { PackageDeletionService } from './package-deletion.service';
import { ConsolidatedDeletionService } from './consolidated-deletion.service';

@Module({
  imports: [TypeOrmModule.forFeature([PackageDeletionLog]), NotificationsModule],
  controllers: [PackageDeletionController],
  providers: [PackageDeletionService, ConsolidatedDeletionService],
  exports: [ConsolidatedDeletionService],
})
export class PackageDeletionModule {}
