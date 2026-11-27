import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import mediaConfig from '../config/media.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { InvalidMediaError } from './media.errors';
import { MediaModule } from './media.module';
import { MediaService } from './media.service';

const execFileAsync = promisify(execFile);
const URL_TTL_SECONDS = 300;

/** Width from the JPEG start-of-frame marker (SOF0..SOF2). */
const jpegWidth = (jpeg: Buffer): number => {
  for (let i = 2; i < jpeg.length - 9; i++) {
    if (jpeg[i] === 0xff && jpeg[i + 1] >= 0xc0 && jpeg[i + 1] <= 0xc2) {
      return jpeg.readUInt16BE(i + 7);
    }
  }
  throw new Error('no SOF marker found');
};

/** Generates the 3s 1920x1080 test video (no audio) with ffmpeg's testsrc. */
const generateTestVideo = async (): Promise<Buffer> => {
  const dir = await mkdtemp(join(tmpdir(), 'media-spec-'));
  const file = join(dir, 'testsrc.mp4');
  try {
    await execFileAsync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=3:size=1920x1080:rate=25',
      '-pix_fmt',
      'yuv420p',
      file,
    ]);
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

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
    await storage.putObject(
      textKey,
      Buffer.from('this is plain text, not a video\n'.repeat(100)),
      'video/mp4',
    );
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
