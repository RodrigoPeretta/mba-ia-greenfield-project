import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { InvalidMediaError } from '../media/media.errors';
import { MediaService } from '../media/media.service';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessingService } from './video-processing.service';
import { VIDEO_FAILURE_REASONS } from './videos.constants';

describe('VideoProcessingService', () => {
  const videoId = '5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a';
  let service: VideoProcessingService;
  const videoRepository = { findOneBy: jest.fn(), update: jest.fn() };
  const storageService = {
    headObject: jest.fn(),
    presignGetObject: jest.fn(),
    putObject: jest.fn(),
  };
  const mediaService = {
    probe: jest.fn(),
    extractThumbnail: jest.fn(),
    thumbnailTimestamp: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: StorageService, useValue: storageService },
        { provide: MediaService, useValue: mediaService },
      ],
    }).compile();
    service = module.get(VideoProcessingService);
  });

  describe('processVideo', () => {
    it.each([VideoStatus.DRAFT, VideoStatus.READY, VideoStatus.FAILED])(
      'should do nothing when the video is %s',
      async (status) => {
        videoRepository.findOneBy.mockResolvedValue({ id: videoId, status });

        await service.processVideo(videoId);

        expect(mediaService.probe).not.toHaveBeenCalled();
        expect(storageService.putObject).not.toHaveBeenCalled();
        expect(videoRepository.update).not.toHaveBeenCalled();
      },
    );

    it('should do nothing when the video no longer exists', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await service.processVideo(videoId);

      expect(mediaService.probe).not.toHaveBeenCalled();
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('should fail with a retryable (non-InvalidMedia) error when the original is missing', async () => {
      videoRepository.findOneBy.mockResolvedValue({
        id: videoId,
        status: VideoStatus.PROCESSING,
      });
      storageService.headObject.mockResolvedValue(null);

      const error = await service
        .processVideo(videoId)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(InvalidMediaError);
      expect(mediaService.probe).not.toHaveBeenCalled();
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('should propagate InvalidMediaError without writing a thumbnail or status', async () => {
      videoRepository.findOneBy.mockResolvedValue({
        id: videoId,
        status: VideoStatus.PROCESSING,
      });
      storageService.headObject.mockResolvedValue({ contentLength: 1 });
      storageService.presignGetObject.mockResolvedValue('http://minio/signed');
      const invalid = new InvalidMediaError('no video stream');
      mediaService.probe.mockRejectedValue(invalid);

      await expect(service.processVideo(videoId)).rejects.toBe(invalid);

      expect(storageService.putObject).not.toHaveBeenCalled();
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('should read the original through an internal signed URL', async () => {
      videoRepository.findOneBy.mockResolvedValue({
        id: videoId,
        status: VideoStatus.PROCESSING,
      });
      storageService.headObject.mockResolvedValue({ contentLength: 1 });
      storageService.presignGetObject.mockResolvedValue('http://minio/signed');
      mediaService.probe.mockResolvedValue({ duration_ms: 3000 });
      mediaService.thumbnailTimestamp.mockReturnValue(0.3);
      mediaService.extractThumbnail.mockResolvedValue(Buffer.from([0xff]));
      videoRepository.update.mockResolvedValue({ affected: 1 });

      await service.processVideo(videoId);

      expect(storageService.presignGetObject).toHaveBeenCalledWith(
        `videos/${videoId}/original`,
        expect.objectContaining({ audience: 'internal' }),
      );
      expect(mediaService.probe).toHaveBeenCalledWith('http://minio/signed');
      expect(mediaService.extractThumbnail).toHaveBeenCalledWith(
        'http://minio/signed',
        0.3,
      );
    });
  });

  describe('markFailed', () => {
    it('should only transition a video that is still processing', async () => {
      videoRepository.update.mockResolvedValue({ affected: 0 });

      await service.markFailed(videoId, VIDEO_FAILURE_REASONS.INVALID_MEDIA);

      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: videoId, status: VideoStatus.PROCESSING },
        {
          status: VideoStatus.FAILED,
          failure_reason: VIDEO_FAILURE_REASONS.INVALID_MEDIA,
        },
      );
    });
  });
});
