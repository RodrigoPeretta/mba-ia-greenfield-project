import { randomBytes } from 'crypto';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { generateVideoSlug } from './slug.util';
import { VideoNotFoundException } from './videos.exceptions';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const ORIGINAL_SIZE = 256 * 1024;

describe('VideosService (integration — DB + MinIO)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [VideosService],
    }).compile();
    service = module.get(VideosService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
  });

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
      await storage.deleteObject(videoObjectKeys(video.id).original);
    }
  }

  async function createOwner(tag: string): Promise<User> {
    const user = await dataSource.getRepository(User).save({
      email: `${tag}@example.com`,
      password: 'hashed',
    });
    await dataSource.getRepository(Channel).save({
      name: tag,
      nickname: tag,
      user_id: user.id,
    });
    return user;
  }

  /** A `ready` video of `owner` whose original holds `content`. */
  async function createReadyVideo(
    owner: User,
    content: Buffer,
  ): Promise<Video> {
    const channel = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: owner.id });
    const video = await videoRepository.save({
      channel_id: channel.id,
      slug: generateVideoSlug(),
      title: 'aula',
      status: VideoStatus.READY,
      original_filename: 'aula.mp4',
      content_type: 'video/mp4',
      size_bytes: content.length,
      processed_at: new Date(),
    });
    await storage.putObject(
      videoObjectKeys(video.id).original,
      content,
      'video/mp4',
    );
    return video;
  }

  it("should not find another user's video by slug (same 404 as a missing slug)", async () => {
    const owner = await createOwner('owner');
    const other = await createOwner('other');
    const video = await createReadyVideo(owner, randomBytes(1024));

    await expect(
      service.findOwnBySlug(other.id, video.slug),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
    await expect(
      service.findOwnBySlug(owner.id, generateVideoSlug()),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
    await expect(
      service.findOwnBySlug(owner.id, video.slug),
    ).resolves.toMatchObject({ id: video.id });
  });

  it('should hand out a stream URL that the storage serves with Range → 206', async () => {
    const owner = await createOwner('owner');
    const content = randomBytes(ORIGINAL_SIZE);
    const video = await createReadyVideo(owner, content);

    const { url } = await service.getStreamUrl(owner.id, video.slug);
    const response = await fetch(url, { headers: { Range: 'bytes=0-99' } });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(
      `bytes 0-99/${ORIGINAL_SIZE}`,
    );
    const body = Buffer.from(await response.arrayBuffer());
    expect(body).toHaveLength(100);
    expect(body.equals(content.subarray(0, 100))).toBe(true);
  });
});
