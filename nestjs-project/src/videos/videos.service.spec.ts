import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import {
  VideoNotFoundException,
  VideoNotReadyException,
} from './videos.exceptions';
import { attachmentDisposition, VideosService } from './videos.service';

const userId = 'b0c1d2e3-0000-4000-8000-000000000001';
const slug = 'dQw4w9WgXcQ';

const buildVideo = (overrides: Partial<Video> = {}): Video =>
  ({
    id: '5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a',
    slug,
    title: 'aula',
    status: VideoStatus.READY,
    original_filename: 'aula.mp4',
    content_type: 'video/mp4',
    size_bytes: 1024,
    duration_ms: 3000,
    width: 1920,
    height: 1080,
    video_codec: 'h264',
    audio_codec: null,
    format_name: 'mov,mp4',
    thumbnail_key: 'videos/5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a/thumbnail.jpg',
    failure_reason: null,
    created_at: new Date('2026-11-01T10:00:00Z'),
    processed_at: new Date('2026-11-01T10:05:00Z'),
    ...overrides,
  }) as Video;

describe('VideosService', () => {
  let service: VideosService;
  const videoRepository = { findOne: jest.fn() };
  const storageService = { presignGetObject: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    storageService.presignGetObject.mockResolvedValue('http://minio/signed');
    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: StorageService, useValue: storageService },
        {
          provide: videosConfig.KEY,
          useValue: { playbackUrlTtlSeconds: 14400 },
        },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  describe('getDetails', () => {
    it('should sign the thumbnail with the public client when the video is ready', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      const details = await service.getDetails(userId, slug);

      expect(details.thumbnail_url).toBe('http://minio/signed');
      expect(storageService.presignGetObject).toHaveBeenCalledWith(
        'videos/5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a/thumbnail.jpg',
        expect.objectContaining({ audience: 'public', expiresIn: 14400 }),
      );
      expect(details.created_at).toBe('2026-11-01T10:00:00.000Z');
      expect(details.processed_at).toBe('2026-11-01T10:05:00.000Z');
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'should return thumbnail_url null when the video is %s',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(
          buildVideo({ status, processed_at: null }),
        );

        const details = await service.getDetails(userId, slug);

        expect(details.thumbnail_url).toBeNull();
        expect(details.processed_at).toBeNull();
        expect(storageService.presignGetObject).not.toHaveBeenCalled();
      },
    );

    it('should throw VideoNotFoundException when no own video matches the slug', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(service.getDetails(userId, slug)).rejects.toBeInstanceOf(
        VideoNotFoundException,
      );
    });
  });

  describe('getStreamUrl / getDownloadUrl', () => {
    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'should throw VideoNotReadyException for a %s video',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(buildVideo({ status }));

        await expect(service.getStreamUrl(userId, slug)).rejects.toBeInstanceOf(
          VideoNotReadyException,
        );
        await expect(
          service.getDownloadUrl(userId, slug),
        ).rejects.toBeInstanceOf(VideoNotReadyException);
        expect(storageService.presignGetObject).not.toHaveBeenCalled();
      },
    );

    it('should sign the original without Content-Disposition for streaming', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      await expect(service.getStreamUrl(userId, slug)).resolves.toEqual({
        url: 'http://minio/signed',
        expires_in: 14400,
      });
      expect(storageService.presignGetObject).toHaveBeenCalledWith(
        'videos/5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a/original',
        { audience: 'public', expiresIn: 14400, contentDisposition: undefined },
      );
    });

    it('should sign the download with a sanitized attachment Content-Disposition', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ original_filename: 'aula "final"\r\n\u0000.mp4' }),
      );

      await service.getDownloadUrl(userId, slug);

      expect(storageService.presignGetObject).toHaveBeenCalledWith(
        'videos/5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a/original',
        expect.objectContaining({
          contentDisposition: 'attachment; filename="aula final.mp4"',
        }),
      );
    });
  });

  describe('attachmentDisposition', () => {
    it('should keep a plain filename as-is', () => {
      expect(attachmentDisposition('aula final.mp4')).toBe(
        'attachment; filename="aula final.mp4"',
      );
    });

    it('should strip quotes, control characters and DEL', () => {
      expect(attachmentDisposition('a"b\tc\u007fd.mp4')).toBe(
        'attachment; filename="abcd.mp4"',
      );
    });

    it('should add an RFC 6266 filename* with an ASCII fallback for non-ASCII names', () => {
      expect(attachmentDisposition('aula de programação.mp4')).toBe(
        'attachment; filename="aula de programacao.mp4"; ' +
          "filename*=UTF-8''aula%20de%20programa%C3%A7%C3%A3o.mp4",
      );
    });

    it("should replace non-latin characters in the fallback and encode '()* in filename*", () => {
      expect(attachmentDisposition("vídeo (1) 日本'*.mp4")).toBe(
        'attachment; filename="video (1) __\'*.mp4"; ' +
          "filename*=UTF-8''v%C3%ADdeo%20%281%29%20%E6%97%A5%E6%9C%AC%27%2A.mp4",
      );
    });
  });
});
