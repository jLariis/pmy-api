import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PackageDeletionLog } from 'src/entities/package-deletion-log.entity';
import { PackageDeletionController } from './package-deletion.controller';
import { PackageDeletionService } from './package-deletion.service';

@Module({
  imports: [TypeOrmModule.forFeature([PackageDeletionLog])],
  controllers: [PackageDeletionController],
  providers: [PackageDeletionService],
})
export class PackageDeletionModule {}
