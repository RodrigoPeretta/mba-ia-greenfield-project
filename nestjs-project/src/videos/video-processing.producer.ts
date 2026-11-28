import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { VIDEO_JOBS, VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';

export interface ProcessVideoJobData {
  videoId: string;
}

/** Retries spaced 10s, 20s; the `videos` table is the source of truth, so jobs are not kept. */
export const PROCESS_VIDEO_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 10000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const;

@Injectable()
export class VideoProcessingProducer {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<ProcessVideoJobData>,
  ) {}

  /** `jobId = videoId` makes a repeated enqueue of a pending video a no-op. */
  async enqueue(videoId: string): Promise<void> {
    await this.queue.add(
      VIDEO_JOBS.PROCESS_VIDEO,
      { videoId },
      { ...PROCESS_VIDEO_JOB_OPTIONS, jobId: videoId },
    );
  }
}
