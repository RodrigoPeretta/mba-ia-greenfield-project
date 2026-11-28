import { Module } from '@nestjs/common';
import { rootConfigModule, rootTypeOrmModule } from './config/root-modules';
import { QueueModule } from './queue/queue.module';
import { StorageModule } from './storage/storage.module';
import { VideoProcessingModule } from './videos/video-processing.module';

/**
 * Root module of the video worker process: same configuration, database,
 * queue broker and storage as the API, but no HTTP layer (no controllers,
 * no AuthModule).
 */
@Module({
  imports: [
    rootConfigModule,
    rootTypeOrmModule,
    QueueModule,
    StorageModule,
    VideoProcessingModule,
  ],
})
export class WorkerModule {}
