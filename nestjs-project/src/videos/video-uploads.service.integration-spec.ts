import { randomBytes } from 'crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { QueueModule } from '../queue/queue.module';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoUploadsService } from './video-uploads.service';
import { VideoNotFoundException } from './videos.exceptions';
import { VideosModule } from './videos.module';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideoUploadsService (integration — DB + MinIO)', () => {
  let module: TestingModule;
  let service: VideoUploadsService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let queue: Queue;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        QueueModule,
        VideosModule,
      ],
    }).compile();
    service = module.get(VideoUploadsService);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await cleanVideosStorage();
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanVideosStorage();
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
  });

  /**
   * MinIO lists multipart uploads only by exact key, so abort through the
   * persisted upload ids; completed originals are deleted by key.
   */
  async function cleanVideosStorage(): Promise<void> {
    const videos = await videoRepository.find();
    for (const video of videos) {
      const key = videoObjectKeys(video.id).original;
      if (video.upload_id) {
        await storage.abortMultipartUpload(key, video.upload_id);
      }
      await storage.deleteObject(key);
    }
  }

  async function createUserWithChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const user = await dataSource.getRepository(User).save({
      email: 'uploader@example.com',
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: 'uploader',
      nickname: 'uploader',
      user_id: user.id,
    });
    return { user, channel };
  }

  it('should persist the draft with upload_id and open the multipart on videos/{id}/original', async () => {
    const { user, channel } = await createUserWithChannel();

    const result = await service.initiate(user.id, {
      filename: 'aula.mp4',
      content_type: 'video/mp4',
      size_bytes: 157286400,
    });

    const saved = await videoRepository.findOneByOrFail({ id: result.id });
    expect(saved).toMatchObject({
      channel_id: channel.id,
      slug: result.slug,
      title: 'aula',
      status: VideoStatus.DRAFT,
      original_filename: 'aula.mp4',
      content_type: 'video/mp4',
      size_bytes: 157286400,
    });
    expect(saved.upload_id).toEqual(expect.any(String));
    await expect(
      storage.listParts(videoObjectKeys(saved.id).original, saved.upload_id!),
    ).resolves.toEqual([]);
  });

  it('should remove the draft from the DB when the storage fails to open the multipart', async () => {
    const { user } = await createUserWithChannel();
    const storageError = new Error('storage down');
    const spy = jest
      .spyOn(storage, 'createMultipartUpload')
      .mockRejectedValueOnce(storageError);

    await expect(
      service.initiate(user.id, {
        filename: 'aula.mp4',
        content_type: 'video/mp4',
        size_bytes: 1024,
      }),
    ).rejects.toBe(storageError);

    expect(await videoRepository.count()).toBe(0);
    spy.mockRestore();
  });

  describe('parts and cancel', () => {
    const PART_BYTES = 5 * 1024 * 1024;

    async function initiateDraft(userId: string): Promise<Video> {
      const { id } = await service.initiate(userId, {
        filename: 'aula.mp4',
        content_type: 'video/mp4',
        size_bytes: 157286400,
      });
      return videoRepository.findOneByOrFail({ id });
    }

    it('should list a part uploaded through a signed URL', async () => {
      const { user } = await createUserWithChannel();
      const video = await initiateDraft(user.id);

      const { parts } = await service.presignParts(user.id, video.id, [1]);
      const response = await fetch(parts[0].url, {
        method: 'PUT',
        body: Uint8Array.from(randomBytes(PART_BYTES)),
      });
      expect(response.status).toBe(200);
      const etag = response.headers.get('etag');

      const uploaded = await service.listUploadedParts(user.id, video.id);

      expect(uploaded).toEqual({
        parts: [{ part_number: 1, etag, size: PART_BYTES }],
        part_size: 67108864,
        part_count: 3,
      });
    });

    it('should abort the multipart and delete the draft on cancel', async () => {
      const { user } = await createUserWithChannel();
      const video = await initiateDraft(user.id);

      await service.cancel(user.id, video.id);

      expect(await videoRepository.findOneBy({ id: video.id })).toBeNull();
      await expect(
        storage.listParts(videoObjectKeys(video.id).original, video.upload_id!),
      ).rejects.toMatchObject({ name: 'NoSuchUpload' });
    });

    it("should hide another user's draft as VideoNotFoundException", async () => {
      const { user } = await createUserWithChannel();
      const video = await initiateDraft(user.id);
      const stranger = await dataSource.getRepository(User).save({
        email: 'stranger@example.com',
        password: 'hashed',
      });

      await expect(
        service.cancel(stranger.id, video.id),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(await videoRepository.findOneBy({ id: video.id })).not.toBeNull();
    });
  });

  describe('complete', () => {
    const PART_BYTES = 6 * 1024 * 1024;

    it('should move the video to processing and enqueue process-video with jobId = videoId', async () => {
      const { user } = await createUserWithChannel();
      const { id } = await service.initiate(user.id, {
        filename: 'aula.mp4',
        content_type: 'video/mp4',
        size_bytes: PART_BYTES,
      });
      const { parts } = await service.presignParts(user.id, id, [1]);
      const response = await fetch(parts[0].url, {
        method: 'PUT',
        body: Uint8Array.from(randomBytes(PART_BYTES)),
      });
      const etag = response.headers.get('etag')!;

      const result = await service.complete(user.id, id, [
        { part_number: 1, etag },
      ]);

      expect(result).toMatchObject({ id, status: VideoStatus.PROCESSING });
      const saved = await videoRepository.findOneByOrFail({ id });
      expect(saved.status).toBe(VideoStatus.PROCESSING);
      expect(saved.upload_id).toBeNull();
      expect(saved.processing_started_at).toBeInstanceOf(Date);
      expect(saved.size_bytes).toBe(PART_BYTES);
      await expect(
        storage.headObject(videoObjectKeys(id).original),
      ).resolves.toMatchObject({ contentLength: PART_BYTES });

      const job = await queue.getJob(id);
      expect(job?.name).toBe('process-video');
      expect(job?.data).toEqual({ videoId: id });
    });
  });
});
