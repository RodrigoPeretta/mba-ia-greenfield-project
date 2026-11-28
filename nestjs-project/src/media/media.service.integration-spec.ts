import { randomUUID } from 'crypto';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import mediaConfig from '../config/media.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { InvalidMediaError } from './media.errors';
import { MediaModule } from './media.module';
import { MediaService } from './media.service';
import {
  generateTestVideo,
  jpegWidth,
  NOT_A_VIDEO,
} from '../test/media-fixtures';

const URL_TTL_SECONDS = 300;

describe('MediaService (integration — ffprobe/ffmpeg over MinIO signed URLs)', () => {
  let module: TestingModule;
  let media: MediaService;
  let storage: StorageService;
  const prefix = `test/media-spec/${randomUUID()}`;
  const videoKey = `${prefix}/original`;
  const textKey = `${prefix}/not-a-video.mp4`;

  const signedUrl = (key: string): Promise<string> =>
    storage.presignGetObject(key, {
      audience: 'internal',
      expiresIn: URL_TTL_SECONDS,
    });

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, mediaConfig],
        }),
        StorageModule,
        MediaModule,
      ],
    }).compile();
    media = module.get(MediaService);
    storage = module.get(StorageService);

    await storage.putObject(videoKey, await generateTestVideo(), 'video/mp4');
    await storage.putObject(textKey, NOT_A_VIDEO, 'video/mp4');
  }, 60000);

  afterAll(async () => {
    await storage.deleteObject(videoKey);
    await storage.deleteObject(textKey);
    await module.close();
  });

  describe('probe', () => {
    it('should read duration, dimensions and codecs from the signed URL', async () => {
      const metadata = await media.probe(await signedUrl(videoKey));

      expect(metadata.duration_ms).toBeGreaterThanOrEqual(2900);
      expect(metadata.duration_ms).toBeLessThanOrEqual(3100);
      expect(metadata.width).toBe(1920);
      expect(metadata.height).toBe(1080);
      expect(metadata.video_codec).toEqual(expect.any(String));
      expect(metadata.video_codec).not.toBe('');
      expect(metadata.audio_codec).toBeNull();
      expect(metadata.format_name).toContain('mp4');
    });

    it('should reject a text file disguised as .mp4 with InvalidMediaError', async () => {
      await expect(
        media.probe(await signedUrl(textKey)),
      ).rejects.toBeInstanceOf(InvalidMediaError);
    });
  });

  describe('probe — input that cannot be fetched', () => {
    it('should not report a missing object (HTTP 404) as InvalidMediaError', async () => {
      const error = await media
        .probe(await signedUrl(`${prefix}/missing`))
        .catch((e: unknown) => e);

      expect(error).toBeDefined();
      expect(error).not.toBeInstanceOf(InvalidMediaError);
    });

    it('should not report an unreachable storage as InvalidMediaError', async () => {
      // Port 1 on the MinIO host: connection refused.
      const unreachable = (await signedUrl(videoKey)).replace(':9000', ':1');

      const error = await media.probe(unreachable).catch((e: unknown) => e);

      expect(error).toBeDefined();
      expect(error).not.toBeInstanceOf(InvalidMediaError);
    });
  });

  describe('extractThumbnail', () => {
    it('should return a 1280px-wide JPEG frame', async () => {
      const thumbnail = await media.extractThumbnail(
        await signedUrl(videoKey),
        media.thumbnailTimestamp(3000),
      );

      expect(thumbnail.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(jpegWidth(thumbnail)).toBe(1280);
    });
  });
});
