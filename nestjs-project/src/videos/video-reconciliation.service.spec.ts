import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import videosConfig from '../config/videos.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessingProducer } from './video-processing.producer';
import { VideoReconciliationService } from './video-reconciliation.service';

describe('VideoReconciliationService', () => {
  let service: VideoReconciliationService;
  const videoRepository = { find: jest.fn(), delete: jest.fn() };
  const queue = { getJob: jest.fn() };
  const producer = { enqueue: jest.fn() };
  const storageService = {
    abortMultipartUpload: jest.fn(),
    deleteObject: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        VideoReconciliationService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: queue },
        { provide: VideoProcessingProducer, useValue: producer },
        { provide: StorageService, useValue: storageService },
        {
          provide: videosConfig.KEY,
          useValue: { processingStaleMinutes: 60, abandonedUploadHours: 24 },
        },
      ],
    }).compile();
    service = module.get(VideoReconciliationService);
  });

  describe('requeueStaleProcessing', () => {
    it.each(['active', 'waiting', 'delayed'])(
      'should not re-enqueue a video whose job is %s',
      async (state) => {
        videoRepository.find.mockResolvedValue([{ id: 'v1' }]);
        const job = {
          getState: jest.fn().mockResolvedValue(state),
          remove: jest.fn(),
        };
        queue.getJob.mockResolvedValue(job);

        await expect(service.requeueStaleProcessing()).resolves.toBe(0);

        expect(producer.enqueue).not.toHaveBeenCalled();
        expect(job.remove).not.toHaveBeenCalled();
      },
    );

    it('should enqueue a stale video that has no job', async () => {
      videoRepository.find.mockResolvedValue([{ id: 'v1' }]);
      queue.getJob.mockResolvedValue(undefined);

      await expect(service.requeueStaleProcessing()).resolves.toBe(1);

      expect(producer.enqueue).toHaveBeenCalledWith('v1');
    });

    it('should remove a finished job holding the jobId before enqueuing again', async () => {
      videoRepository.find.mockResolvedValue([{ id: 'v1' }]);
      const order: string[] = [];
      queue.getJob.mockResolvedValue({
        getState: jest.fn().mockResolvedValue('failed'),
        remove: jest.fn(() => {
          order.push('remove');
          return Promise.resolve();
        }),
      });
      producer.enqueue.mockImplementation(() => {
        order.push('enqueue');
        return Promise.resolve();
      });

      await service.requeueStaleProcessing();

      expect(order).toEqual(['remove', 'enqueue']);
    });
  });

  describe('cleanupAbandonedUploads', () => {
    it('should keep going when one draft fails, and report only the removed ones', async () => {
      videoRepository.find.mockResolvedValue([
        { id: 'v1', upload_id: 'u1' },
        { id: 'v2', upload_id: 'u2' },
        { id: 'v3', upload_id: null },
      ]);
      storageService.abortMultipartUpload.mockImplementation(
        (_key: string, uploadId: string) =>
          uploadId === 'u1'
            ? Promise.reject(new Error('storage down'))
            : Promise.resolve(true),
      );

      await expect(service.cleanupAbandonedUploads()).resolves.toBe(2);

      expect(videoRepository.delete).toHaveBeenCalledTimes(2);
      expect(videoRepository.delete).toHaveBeenCalledWith({
        id: 'v2',
        status: VideoStatus.DRAFT,
      });
      expect(videoRepository.delete).toHaveBeenCalledWith({
        id: 'v3',
        status: VideoStatus.DRAFT,
      });
      expect(videoRepository.delete).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'v1' }),
      );
    });

    it('should not abort a multipart for a draft without upload_id', async () => {
      videoRepository.find.mockResolvedValue([{ id: 'v3', upload_id: null }]);

      await service.cleanupAbandonedUploads();

      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(storageService.deleteObject).toHaveBeenCalledWith(
        'videos/v3/original',
      );
    });
  });
});
