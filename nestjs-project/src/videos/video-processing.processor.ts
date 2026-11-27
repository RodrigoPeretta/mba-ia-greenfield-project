import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { InvalidMediaError } from '../media/media.errors';
import { VIDEO_JOBS, VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import type { ProcessVideoJobData } from './video-processing.producer';
import { VideoProcessingService } from './video-processing.service';
import {
  VIDEO_FAILURE_REASONS,
  type VideoFailureReason,
} from './videos.constants';

/** One FFmpeg job at a time; lock long enough for multi-GB probes. */
export const VIDEO_PROCESSING_WORKER_OPTIONS = {
  concurrency: 1,
  lockDuration: 300000,
} as const;

@Processor(VIDEO_PROCESSING_QUEUE, VIDEO_PROCESSING_WORKER_OPTIONS)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(private readonly videoProcessingService: VideoProcessingService) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case VIDEO_JOBS.PROCESS_VIDEO:
        return this.processVideo(job as Job<ProcessVideoJobData>);
      default:
        throw new UnrecoverableError(`Unknown job name: ${job.name}`);
    }
  }

  private async processVideo(job: Job<ProcessVideoJobData>): Promise<void> {
    try {
      await this.videoProcessingService.processVideo(job.data.videoId);
    } catch (error) {
      // Unreadable media will never succeed: skip the remaining attempts.
      if (error instanceof InvalidMediaError) {
        throw new UnrecoverableError(VIDEO_FAILURE_REASONS.INVALID_MEDIA);
      }
      throw error;
    }
  }

  /**
   * Fires on every failed attempt. Only a terminal failure (unrecoverable, or
   * the last attempt) marks the video `failed`. Runs outside the job context,
   * so errors are logged and never rethrown (that would crash the worker).
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, error: Error): Promise<void> {
    if (job?.name !== VIDEO_JOBS.PROCESS_VIDEO) return;
    const { videoId } = (job as Job<ProcessVideoJobData>).data;

    const reason = this.terminalReason(job, error);
    if (!reason) {
      this.logger.warn(
        `Video ${videoId}: attempt ${job.attemptsMade}/${job.opts.attempts} failed, will retry: ${error.message}`,
      );
      return;
    }

    this.logger.error(
      `Video ${videoId} failed (${reason}): ${error.message}`,
      error.stack,
    );
    try {
      await this.videoProcessingService.markFailed(videoId, reason);
    } catch (markError) {
      this.logger.error(
        `Could not mark video ${videoId} as failed`,
        markError instanceof Error ? markError.stack : String(markError),
      );
    }
  }

  private terminalReason(job: Job, error: Error): VideoFailureReason | null {
    if (error instanceof UnrecoverableError) {
      return VIDEO_FAILURE_REASONS.INVALID_MEDIA;
    }
    if (job.attemptsMade >= (job.opts.attempts ?? 1)) {
      return VIDEO_FAILURE_REASONS.PROCESSING_FAILED;
    }
    return null;
  }
}
