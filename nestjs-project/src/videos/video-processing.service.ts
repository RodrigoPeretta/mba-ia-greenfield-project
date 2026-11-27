import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MediaService } from '../media/media.service';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import { Video, VideoStatus } from './entities/video.entity';
import {
  THUMBNAIL_CONTENT_TYPE,
  type VideoFailureReason,
} from './videos.constants';

/** Signed URL lifetime for ffprobe/ffmpeg reads; covers the probe timeout. */
const PROCESSING_READ_URL_TTL_SECONDS = 3600;

/** Takes a video from `processing` to a terminal status; every step is idempotent. */
@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly mediaService: MediaService,
  ) {}

  /**
   * Extracts metadata and a thumbnail, then marks the video `ready` in a single
   * update. A video no longer `processing` (already ready/failed, or removed) is
   * a no-op, so at-least-once redelivery is harmless. `InvalidMediaError`
   * propagates for the caller to make it terminal.
   */
  async processVideo(videoId: string): Promise<void> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (video?.status !== VideoStatus.PROCESSING) {
      this.logger.log(
        `Skipping video ${videoId}: status is ${video?.status ?? 'missing'}`,
      );
      return;
    }

    const keys = videoObjectKeys(videoId);
    // Checked before ffprobe: a storage failure here is an S3 error and a
    // missing original is an infra problem, never "invalid media" — both stay
    // retryable (PROCESSING_FAILED once the attempts run out).
    const original = await this.storageService.headObject(keys.original);
    if (!original) {
      throw new Error(`Original object missing for video ${videoId}`);
    }

    const url = await this.storageService.presignGetObject(keys.original, {
      audience: 'internal',
      expiresIn: PROCESSING_READ_URL_TTL_SECONDS,
    });

    const metadata = await this.mediaService.probe(url);
    const thumbnail = await this.mediaService.extractThumbnail(
      url,
      this.mediaService.thumbnailTimestamp(metadata.duration_ms),
    );
    // Deterministic key: a redelivered job overwrites the same object.
    await this.storageService.putObject(
      keys.thumbnail,
      thumbnail,
      THUMBNAIL_CONTENT_TYPE,
    );

    await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      {
        ...metadata,
        status: VideoStatus.READY,
        thumbnail_key: keys.thumbnail,
        processed_at: new Date(),
        failure_reason: null,
      },
    );
  }

  /** Terminal failure; only a video still `processing` transitions. */
  async markFailed(videoId: string, reason: VideoFailureReason): Promise<void> {
    const { affected } = await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      { status: VideoStatus.FAILED, failure_reason: reason },
    );
    if (!affected) {
      this.logger.warn(
        `Video ${videoId} not marked failed (${reason}): no longer processing`,
      );
    }
  }
}
