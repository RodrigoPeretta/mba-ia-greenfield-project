import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MediaModule } from '../media/media.module';
import { StorageModule } from '../storage/storage.module';
import { UsersModule } from '../users/users.module';
import { Video } from './entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';
import { VideoProcessingService } from './video-processing.service';
import { VideoQueueModule } from './video-queue.module';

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
  providers: [VideoProcessingService, VideoProcessingProcessor],
})
export class VideoProcessingModule {}
