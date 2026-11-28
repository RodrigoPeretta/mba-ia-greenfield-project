import { Test } from '@nestjs/testing';
import { type Job, UnrecoverableError } from 'bullmq';
import { InvalidMediaError } from '../media/media.errors';
import { VIDEO_JOBS } from '../queue/queue.constants';
import { VideoProcessingProcessor } from './video-processing.processor';
import { VideoProcessingService } from './video-processing.service';
import { VideoReconciliationService } from './video-reconciliation.service';
import { VIDEO_FAILURE_REASONS } from './videos.constants';

const videoId = '5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a';

const buildJob = (overrides: Partial<Job> = {}): Job =>
  ({
    name: VIDEO_JOBS.PROCESS_VIDEO,
    data: { videoId },
    attemptsMade: 1,
    opts: { attempts: 3 },
    ...overrides,
  }) as Job;

describe('VideoProcessingProcessor', () => {
  let processor: VideoProcessingProcessor;
  const videoProcessingService = {
    processVideo: jest.fn(),
    markFailed: jest.fn(),
  };
  const videoReconciliationService = {
    requeueStaleProcessing: jest.fn(),
    cleanupAbandonedUploads: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingProcessor,
        { provide: VideoProcessingService, useValue: videoProcessingService },
        {
          provide: VideoReconciliationService,
          useValue: videoReconciliationService,
        },
      ],
    }).compile();
    processor = module.get(VideoProcessingProcessor);
  });

  describe('process', () => {
    it('should route process-video jobs to processVideo with the job videoId', async () => {
      await processor.process(buildJob());

      expect(videoProcessingService.processVideo).toHaveBeenCalledWith(videoId);
    });

    it('should route reconcile-videos to requeue then cleanup, in sequence', async () => {
      const calls: string[] = [];
      videoReconciliationService.requeueStaleProcessing.mockImplementation(
        () => {
          calls.push('requeue');
          return Promise.resolve(0);
        },
      );
      videoReconciliationService.cleanupAbandonedUploads.mockImplementation(
        () => {
          calls.push('cleanup');
          return Promise.resolve(0);
        },
      );

      await processor.process(
        buildJob({ name: VIDEO_JOBS.RECONCILE_VIDEOS, data: {} }),
      );

      expect(calls).toEqual(['requeue', 'cleanup']);
      expect(videoProcessingService.processVideo).not.toHaveBeenCalled();
    });

    it('should fail unknown job names without retrying and without processing', async () => {
      await expect(
        processor.process(buildJob({ name: 'something-else' })),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(videoProcessingService.processVideo).not.toHaveBeenCalled();
    });

    it('should turn InvalidMediaError into UnrecoverableError(INVALID_MEDIA)', async () => {
      videoProcessingService.processVideo.mockRejectedValue(
        new InvalidMediaError('no video stream'),
      );

      const error = await processor
        .process(buildJob())
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toBe(
        VIDEO_FAILURE_REASONS.INVALID_MEDIA,
      );
    });

    it('should rethrow transient errors as-is so BullMQ retries them', async () => {
      const transient = new Error('storage unavailable');
      videoProcessingService.processVideo.mockRejectedValue(transient);

      await expect(processor.process(buildJob())).rejects.toBe(transient);
    });
  });

  describe('onFailed', () => {
    it('should mark INVALID_MEDIA on an unrecoverable error, even on the first attempt', async () => {
      await processor.onFailed(
        buildJob({ attemptsMade: 1 }),
        new UnrecoverableError(VIDEO_FAILURE_REASONS.INVALID_MEDIA),
      );

      expect(videoProcessingService.markFailed).toHaveBeenCalledWith(
        videoId,
        VIDEO_FAILURE_REASONS.INVALID_MEDIA,
      );
    });

    it('should not mark the video while attempts remain', async () => {
      await processor.onFailed(
        buildJob({ attemptsMade: 2 }),
        new Error('transient'),
      );

      expect(videoProcessingService.markFailed).not.toHaveBeenCalled();
    });

    it('should mark PROCESSING_FAILED once the last attempt fails', async () => {
      await processor.onFailed(
        buildJob({ attemptsMade: 3 }),
        new Error('transient'),
      );

      expect(videoProcessingService.markFailed).toHaveBeenCalledWith(
        videoId,
        VIDEO_FAILURE_REASONS.PROCESSING_FAILED,
      );
    });

    it('should ignore failures of other job names and missing jobs', async () => {
      await processor.onFailed(
        buildJob({ name: VIDEO_JOBS.RECONCILE_VIDEOS, attemptsMade: 3 }),
        new Error('boom'),
      );
      await processor.onFailed(undefined, new Error('boom'));

      expect(videoProcessingService.markFailed).not.toHaveBeenCalled();
    });

    it('should log and swallow an error while marking the video failed', async () => {
      videoProcessingService.markFailed.mockRejectedValue(new Error('db down'));

      await expect(
        processor.onFailed(buildJob({ attemptsMade: 3 }), new Error('x')),
      ).resolves.toBeUndefined();
    });
  });
});
