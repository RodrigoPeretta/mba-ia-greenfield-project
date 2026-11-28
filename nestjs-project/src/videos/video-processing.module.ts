import { InjectQueue } from '@nestjs/bullmq';
import { Module, type OnApplicationBootstrap } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { MediaModule } from '../media/media.module';
import {
  RECONCILE_VIDEOS_SCHEDULER,
  VIDEO_JOBS,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { StorageModule } from '../storage/storage.module';
import { UsersModule } from '../users/users.module';
import { Video } from './entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';
import { VideoProcessingService } from './video-processing.service';
import { VideoQueueModule } from './video-queue.module';
import { VideoReconciliationService } from './video-reconciliation.service';

/**
 * Consumer side of the `video-processing` queue. Imported only by the
 * WorkerModule, so the API process never consumes jobs.
 *
 * UsersModule (which brings ChannelsModule) registers the entities of the
 * relation graph Video → Channel → User: with `autoLoadEntities`, TypeORM only
 * knows entities some module registered via `forFeature`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Video]),
    UsersModule,
    MediaModule,
    StorageModule,
    VideoQueueModule,
  ],
  providers: [
    VideoProcessingService,
    VideoReconciliationService,
    VideoProcessingProcessor,
  ],
})
export class VideoProcessingModule implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue,
  ) {}

  /** Upsert by a fixed id: restarting the worker never adds a second scheduler. */
  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      RECONCILE_VIDEOS_SCHEDULER.ID,
      { every: RECONCILE_VIDEOS_SCHEDULER.EVERY_MS },
      {
        name: VIDEO_JOBS.RECONCILE_VIDEOS,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: true },
      },
    );
  }
}
