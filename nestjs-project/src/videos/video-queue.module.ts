import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { VideoProcessingProducer } from './video-processing.producer';

/** The `video-processing` queue and its producer; shared by the API and the worker. */
@Module({
  imports: [BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })],
  providers: [VideoProcessingProducer],
  exports: [BullModule, VideoProcessingProducer],
})
export class VideoQueueModule {}
