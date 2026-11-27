import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { LessThan, Repository } from 'typeorm';
import videosConfig from '../config/videos.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import { Video, VideoStatus } from './entities/video.entity';
import {
  type ProcessVideoJobData,
  VideoProcessingProducer,
} from './video-processing.producer';

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;

/** Job states in which the job will still run (no need to enqueue again). */
const LIVE_JOB_STATES = new Set([
  'active',
  'waiting',
  'delayed',
  'prioritized',
  'waiting-children',
]);

/**
 * Closes the gaps of the asynchronous upload → processing handshake. Each run
 * is idempotent: whatever one run cannot finish, the next one retries.
 */
@Injectable()
export class VideoReconciliationService {
  private readonly logger = new Logger(VideoReconciliationService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<ProcessVideoJobData>,
    private readonly videoProcessingProducer: VideoProcessingProducer,
    private readonly storageService: StorageService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  /**
   * Re-enqueues `processing` videos older than the stale threshold that have no
   * live job (lost job, or the non-transactional enqueue after the DB commit
   * never happened). Returns how many were re-enqueued.
   */
  async requeueStaleProcessing(): Promise<number> {
    const cutoff = new Date(
      Date.now() - this.config.processingStaleMinutes * MS_PER_MINUTE,
    );
    const stale = await this.videoRepository.find({
      select: { id: true },
      where: {
        status: VideoStatus.PROCESSING,
        processing_started_at: LessThan(cutoff),
      },
    });

    let requeued = 0;
    for (const { id } of stale) {
      const job = await this.queue.getJob(id);
      if (job) {
        if (LIVE_JOB_STATES.has(await job.getState())) continue;
        // A finished job still holding `jobId = videoId` would turn the new
        // enqueue into a no-op, so it goes first.
        await job.remove();
      }
      await this.videoProcessingProducer.enqueue(id);
      requeued++;
      this.logger.log(`Re-enqueued stale processing video ${id}`);
    }
    return requeued;
  }

  /**
   * Removes drafts whose upload was never completed: aborts the multipart,
   * deletes the original (if any) and the record. A failure on one draft is
   * logged and does not stop the others. Returns how many were removed.
   */
  async cleanupAbandonedUploads(): Promise<number> {
    const cutoff = new Date(
      Date.now() - this.config.abandonedUploadHours * MS_PER_HOUR,
    );
    const abandoned = await this.videoRepository.find({
      select: { id: true, upload_id: true },
      where: { status: VideoStatus.DRAFT, created_at: LessThan(cutoff) },
    });

    let removed = 0;
    for (const video of abandoned) {
      try {
        await this.removeAbandonedDraft(video);
        removed++;
      } catch (error) {
        // Background job: log and move on; the next run retries this draft.
        this.logger.error(
          `Could not clean up abandoned draft ${video.id}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
    return removed;
  }

  private async removeAbandonedDraft(
    video: Pick<Video, 'id' | 'upload_id'>,
  ): Promise<void> {
    const key = videoObjectKeys(video.id).original;
    if (video.upload_id) {
      // `false` (NoSuchUpload) means it is already gone: nothing to abort.
      await this.storageService.abortMultipartUpload(key, video.upload_id);
    }
    await this.storageService.deleteObject(key);
    // Guarded by status: a draft completed meanwhile is not deleted.
    await this.videoRepository.delete({
      id: video.id,
      status: VideoStatus.DRAFT,
    });
    this.logger.log(`Removed abandoned draft ${video.id}`);
  }
}
