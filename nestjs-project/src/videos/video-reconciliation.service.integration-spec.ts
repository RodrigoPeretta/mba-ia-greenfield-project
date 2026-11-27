import { randomBytes } from 'crypto';
import type { S3ServiceException } from '@aws-sdk/client-s3';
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
import { VIDEO_JOBS, VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import {
  type ProcessVideoJobData,
  VideoProcessingProducer,
} from './video-processing.producer';
import { VideoQueueModule } from './video-queue.module';
import { VideoReconciliationService } from './video-reconciliation.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideoReconciliationService (integration — DB + MinIO + Valkey)', () => {
  let module: TestingModule;
  let service: VideoReconciliationService;
  let storage: StorageService;
  let producer: VideoProcessingProducer;
  let queue: Queue<ProcessVideoJobData>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channelId: string;

  beforeAll(async () => {
    // No processor here: enqueued jobs stay waiting, so the queue can be inspected.
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        QueueModule,
        VideoQueueModule,
        StorageModule,
      ],
      providers: [VideoReconciliationService],
    }).compile();
    service = module.get(VideoReconciliationService);
    storage = module.get(StorageService);
    producer = module.get(VideoProcessingProducer);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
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
    const user = await dataSource.getRepository(User).save({
      email: 'uploader@example.com',
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: 'uploader',
      nickname: 'uploader',
      user_id: user.id,
    });
    channelId = channel.id;
  });

  async function cleanVideosStorage(): Promise<void> {
    for (const video of await videoRepository.find()) {
      const key = videoObjectKeys(video.id).original;
      if (video.upload_id) {
        await storage.abortMultipartUpload(key, video.upload_id);
      }
      await storage.deleteObject(key);
    }
  }

  const hoursAgo = (hours: number): Date =>
    new Date(Date.now() - hours * 60 * 60 * 1000);

  async function createVideo(fields: Partial<Video>): Promise<Video> {
    return videoRepository.save({
      channel_id: channelId,
      slug: randomBytes(8).toString('base64url').slice(0, 11),
      title: 'aula',
      original_filename: 'aula.mp4',
      content_type: 'video/mp4',
      size_bytes: 1024,
      ...fields,
    });
  }

  /** A draft with a real open multipart, created `hours` ago. */
  async function createDraftWithMultipart(hours: number): Promise<Video> {
    const video = await createVideo({ status: VideoStatus.DRAFT });
    const uploadId = await storage.createMultipartUpload(
      videoObjectKeys(video.id).original,
      'video/mp4',
    );
    // `created_at` is a CreateDateColumn: backdate it with a plain UPDATE.
    await dataSource.query(
      'UPDATE videos SET upload_id = $1, created_at = $2 WHERE id = $3',
      [uploadId, hoursAgo(hours), video.id],
    );
    return { ...video, upload_id: uploadId };
  }

  async function jobsFor(videoId: string): Promise<number> {
    const jobs = await queue.getJobs(['waiting', 'active', 'delayed']);
    return jobs.filter((job) => job.data.videoId === videoId).length;
  }

  describe('requeueStaleProcessing', () => {
    it('should enqueue process-video for a processing video started 2h ago without a job', async () => {
      const video = await createVideo({
        status: VideoStatus.PROCESSING,
        processing_started_at: hoursAgo(2),
      });

      await expect(service.requeueStaleProcessing()).resolves.toBe(1);

      const job = await queue.getJob(video.id);
      expect(job?.name).toBe(VIDEO_JOBS.PROCESS_VIDEO);
      expect(job?.data).toEqual({ videoId: video.id });
      expect(await job?.getState()).toBe('waiting');
    });

    it('should not add a second job while the existing one is still queued', async () => {
      const video = await createVideo({
        status: VideoStatus.PROCESSING,
        processing_started_at: hoursAgo(2),
      });
      await producer.enqueue(video.id);

      await expect(service.requeueStaleProcessing()).resolves.toBe(0);

      expect(await jobsFor(video.id)).toBe(1);
    });

    it('should leave a recently started processing video alone', async () => {
      const video = await createVideo({
        status: VideoStatus.PROCESSING,
        processing_started_at: new Date(),
      });

      await expect(service.requeueStaleProcessing()).resolves.toBe(0);

      expect(await queue.getJob(video.id)).toBeUndefined();
    });
  });

  describe('cleanupAbandonedUploads', () => {
    it('should abort the multipart and remove a draft older than 24h, keeping a 1h-old one', async () => {
      const abandoned = await createDraftWithMultipart(25);
      const recent = await createDraftWithMultipart(1);

      await expect(service.cleanupAbandonedUploads()).resolves.toBe(1);

      expect(await videoRepository.findOneBy({ id: abandoned.id })).toBeNull();
      const error = await storage
        .listParts(videoObjectKeys(abandoned.id).original, abandoned.upload_id!)
        .catch((e: unknown) => e);
      expect((error as S3ServiceException).name).toBe('NoSuchUpload');

      const kept = await videoRepository.findOneByOrFail({ id: recent.id });
      expect(kept.status).toBe(VideoStatus.DRAFT);
      await expect(
        storage.listParts(
          videoObjectKeys(recent.id).original,
          recent.upload_id!,
        ),
      ).resolves.toEqual([]);
    });

    it('should not touch old videos that are no longer drafts', async () => {
      const ready = await createVideo({ status: VideoStatus.READY });
      await dataSource.query(
        'UPDATE videos SET created_at = $1 WHERE id = $2',
        [hoursAgo(48), ready.id],
      );

      await expect(service.cleanupAbandonedUploads()).resolves.toBe(0);

      expect(await videoRepository.findOneBy({ id: ready.id })).not.toBeNull();
    });
  });
});
