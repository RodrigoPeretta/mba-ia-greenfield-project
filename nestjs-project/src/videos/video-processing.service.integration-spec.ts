import { randomBytes } from 'crypto';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import mediaConfig from '../config/media.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { InvalidMediaError } from '../media/media.errors';
import { MediaModule } from '../media/media.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import {
  generateTestVideo,
  jpegWidth,
  NOT_A_VIDEO,
} from '../test/media-fixtures';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessingService } from './video-processing.service';
import { VIDEO_FAILURE_REASONS } from './videos.constants';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideoProcessingService (integration — DB + MinIO + ffmpeg)', () => {
  let module: TestingModule;
  let service: VideoProcessingService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let testVideo: Buffer;

  beforeAll(async () => {
    // The service with its real collaborators, without the processor: no
    // BullMQ worker is started here (the processor has its own unit test).
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, mediaConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
        MediaModule,
      ],
      providers: [VideoProcessingService],
    }).compile();
    service = module.get(VideoProcessingService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    testVideo = await generateTestVideo();
  }, 60000);

  afterAll(async () => {
    await cleanVideosStorage();
    await module.close();
  });

  beforeEach(async () => {
    await cleanVideosStorage();
    await cleanAllTables(dataSource);
  });

  async function cleanVideosStorage(): Promise<void> {
    for (const video of await videoRepository.find()) {
      const keys = videoObjectKeys(video.id);
      await storage.deleteObject(keys.original);
      await storage.deleteObject(keys.thumbnail);
    }
  }

  /** A `processing` video whose original object holds `content`. */
  async function createProcessingVideo(content: Buffer): Promise<Video> {
    const user = await dataSource.getRepository(User).save({
      email: `uploader-${randomBytes(4).toString('hex')}@example.com`,
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: 'uploader',
      nickname: `uploader-${randomBytes(4).toString('hex')}`,
      user_id: user.id,
    });
    const video = await videoRepository.save({
      channel_id: channel.id,
      slug: randomBytes(8).toString('base64url').slice(0, 11),
      title: 'aula',
      status: VideoStatus.PROCESSING,
      original_filename: 'aula.mp4',
      content_type: 'video/mp4',
      size_bytes: content.length,
      processing_started_at: new Date(),
    });
    await storage.putObject(
      videoObjectKeys(video.id).original,
      content,
      'video/mp4',
    );
    return video;
  }

  it('should take a valid video to ready with metadata and a JPEG thumbnail', async () => {
    const video = await createProcessingVideo(testVideo);

    await service.processVideo(video.id);

    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    const thumbnailKey = videoObjectKeys(video.id).thumbnail;
    expect(saved).toMatchObject({
      status: VideoStatus.READY,
      width: 1920,
      height: 1080,
      audio_codec: null,
      thumbnail_key: thumbnailKey,
      failure_reason: null,
    });
    expect(saved.duration_ms).toBeGreaterThanOrEqual(2900);
    expect(saved.duration_ms).toBeLessThanOrEqual(3100);
    expect(saved.video_codec).toEqual(expect.any(String));
    expect(saved.format_name).toEqual(expect.any(String));
    expect(saved.processed_at).toBeInstanceOf(Date);

    const head = await storage.headObject(thumbnailKey);
    expect(head?.contentType).toBe('image/jpeg');
    const response = await fetch(
      await storage.presignGetObject(thumbnailKey, {
        audience: 'internal',
        expiresIn: 60,
      }),
    );
    const thumbnail = Buffer.from(await response.arrayBuffer());
    expect(thumbnail.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(jpegWidth(thumbnail)).toBe(1280);
  });

  it('should leave a ready video and its thumbnail untouched when the job runs again', async () => {
    const video = await createProcessingVideo(testVideo);
    await service.processVideo(video.id);
    const thumbnailKey = videoObjectKeys(video.id).thumbnail;
    const before = await videoRepository.findOneByOrFail({ id: video.id });
    const headBefore = await storage.headObject(thumbnailKey);
    const putSpy = jest.spyOn(storage, 'putObject');

    await service.processVideo(video.id);

    expect(await videoRepository.findOneByOrFail({ id: video.id })).toEqual(
      before,
    );
    expect(putSpy).not.toHaveBeenCalled();
    expect(await storage.headObject(thumbnailKey)).toEqual(headBefore);
    putSpy.mockRestore();
  });

  it('should end failed with INVALID_MEDIA for a file that is not a video', async () => {
    const video = await createProcessingVideo(NOT_A_VIDEO);

    await expect(service.processVideo(video.id)).rejects.toBeInstanceOf(
      InvalidMediaError,
    );
    await service.markFailed(video.id, VIDEO_FAILURE_REASONS.INVALID_MEDIA);

    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved.status).toBe(VideoStatus.FAILED);
    expect(saved.failure_reason).toBe(VIDEO_FAILURE_REASONS.INVALID_MEDIA);
    expect(
      await storage.headObject(videoObjectKeys(video.id).thumbnail),
    ).toBeNull();
  });

  it('should fail with a retryable error, not InvalidMediaError, when the original is missing', async () => {
    const video = await createProcessingVideo(testVideo);
    await storage.deleteObject(videoObjectKeys(video.id).original);

    const error = await service.processVideo(video.id).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(InvalidMediaError);
    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved.status).toBe(VideoStatus.PROCESSING);
  });

  it('should not mark failed a video that already reached ready', async () => {
    const video = await createProcessingVideo(testVideo);
    await service.processVideo(video.id);

    await service.markFailed(video.id, VIDEO_FAILURE_REASONS.PROCESSING_FAILED);

    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved.status).toBe(VideoStatus.READY);
    expect(saved.failure_reason).toBeNull();
  });
});
