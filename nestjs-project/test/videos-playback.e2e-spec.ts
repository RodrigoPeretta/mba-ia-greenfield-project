import { randomBytes } from 'crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { StorageService } from '../src/storage/storage.service';
import { videoObjectKeys } from '../src/storage/video-object-keys';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { generateVideoSlug } from '../src/videos/slug.util';
import {
  createConfirmedUser,
  createVideosE2eApp,
  type E2eUser,
  resetVideosState,
} from './helpers/videos-e2e.helpers';

interface PlaybackBody {
  status?: string;
  duration_ms?: number | null;
  width?: number | null;
  height?: number | null;
  video_codec?: string | null;
  processed_at?: string | null;
  failure_reason?: string | null;
  thumbnail_url?: string | null;
  url?: string;
  expires_in?: number;
  error?: string;
  message?: unknown;
}

const bodyOf = (res: request.Response): PlaybackBody =>
  res.body as PlaybackBody;

const ORIGINAL_BYTES = 2 * 1024 * 1024;
const PLAYBACK_TTL_SECONDS = 14400;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** Minimal JPEG (SOI … EOI): enough for the storage to serve as image/jpeg. */
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9,
]);

/** GETs the signed URL as-is (S3_PUBLIC_ENDPOINT=http://minio:9000 in Jest). */
const fetchPresignedUrl = (
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> => fetch(url, { headers });

const publicOrigin = (): string =>
  new URL(process.env.S3_PUBLIC_ENDPOINT!).origin;

describe('videos-playback', () => {
  let app: INestApplication<App>;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let owner: E2eUser;
  let other: E2eUser;
  let original: Buffer;
  let slugReady: string;
  let slugProcessing: string;

  beforeAll(async () => {
    app = await createVideosE2eApp();
    videoRepository = app.get(DataSource).getRepository(Video);
    storage = app.get(StorageService);
  });

  afterAll(async () => {
    await resetVideosState(app);
    await app.close();
  });

  beforeEach(async () => {
    await resetVideosState(app);
    owner = await createConfirmedUser(app, 'owner@example.com');
    other = await createConfirmedUser(app, 'other@example.com');

    // Seeds without the worker: repository + storage directly.
    original = randomBytes(ORIGINAL_BYTES);
    const ready = await videoRepository.save({
      channel_id: owner.channel.id,
      slug: generateVideoSlug(),
      title: 'aula final',
      status: VideoStatus.READY,
      original_filename: 'aula final.mp4',
      content_type: 'video/mp4',
      size_bytes: ORIGINAL_BYTES,
      duration_ms: 3000,
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      processed_at: new Date(),
    });
    const keys = videoObjectKeys(ready.id);
    await storage.putObject(keys.original, original, 'video/mp4');
    await storage.putObject(keys.thumbnail, JPEG_BYTES, 'image/jpeg');
    await videoRepository.update(
      { id: ready.id },
      { thumbnail_key: keys.thumbnail },
    );
    slugReady = ready.slug;

    const processing = await videoRepository.save({
      channel_id: owner.channel.id,
      slug: generateVideoSlug(),
      title: 'em processamento',
      status: VideoStatus.PROCESSING,
      original_filename: 'proc.mp4',
      content_type: 'video/mp4',
      size_bytes: 1024,
      processing_started_at: new Date(),
    });
    slugProcessing = processing.slug;
  });

  const get = (path: string, user?: E2eUser): request.Test => {
    const req = request(app.getHttpServer()).get(path);
    return user ? req.set('Authorization', `Bearer ${user.accessToken}`) : req;
  };

  // 1. Detalhes do vídeo
  test('detalhes-de-video-ready-com-thumbnail', async () => {
    const res = await get(`/videos/${slugReady}`, owner).expect(200);

    expect(bodyOf(res)).toMatchObject({
      status: 'ready',
      duration_ms: 3000,
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      failure_reason: null,
    });
    expect(bodyOf(res).processed_at).toMatch(ISO_8601);
    const thumbnailUrl = bodyOf(res).thumbnail_url!;
    expect(new URL(thumbnailUrl).origin).toBe(publicOrigin());

    const thumbnail = await fetchPresignedUrl(thumbnailUrl);
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers.get('content-type')).toBe('image/jpeg');
  });

  test('detalhes-de-video-processing-sem-thumbnail', async () => {
    const res = await get(`/videos/${slugProcessing}`, owner).expect(200);

    expect(bodyOf(res)).toMatchObject({
      status: 'processing',
      thumbnail_url: null,
      duration_ms: null,
    });
  });

  // 2. Streaming e download
  test('stream-retorna-url-com-range-206', async () => {
    const res = await get(`/videos/${slugReady}/stream`, owner).expect(200);

    const { url, expires_in } = bodyOf(res);
    expect(new URL(url!).origin).toBe(publicOrigin());
    expect(expires_in).toBe(PLAYBACK_TTL_SECONDS);

    const partial = await fetchPresignedUrl(url!, { Range: 'bytes=0-1023' });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(
      `bytes 0-1023/${ORIGINAL_BYTES}`,
    );
    const body = Buffer.from(await partial.arrayBuffer());
    expect(body).toHaveLength(1024);
    expect(body.equals(original.subarray(0, 1024))).toBe(true);
  });

  test('download-retorna-url-com-attachment', async () => {
    const res = await get(`/videos/${slugReady}/download`, owner).expect(200);

    expect(bodyOf(res).expires_in).toBe(PLAYBACK_TTL_SECONDS);
    const download = await fetchPresignedUrl(bodyOf(res).url!);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toBe(
      'attachment; filename="aula final.mp4"',
    );
    await download.body?.cancel();
  });

  test('stream-e-download-de-video-nao-pronto-retornam-409', async () => {
    const stream = await get(`/videos/${slugProcessing}/stream`, owner).expect(
      409,
    );
    expect(bodyOf(stream).error).toBe('VIDEO_NOT_READY');

    const download = await get(
      `/videos/${slugProcessing}/download`,
      owner,
    ).expect(409);
    expect(bodyOf(download).error).toBe('VIDEO_NOT_READY');
  });

  // 3. Isolamento por dono, validação e autenticação
  test('outro-usuario-recebe-404-igual-a-slug-inexistente', async () => {
    const responses = await Promise.all(
      ['', '/stream', '/download'].map((suffix) =>
        get(`/videos/${slugReady}${suffix}`, other).expect(404),
      ),
    );
    for (const res of responses) {
      expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
    }

    const missing = await get('/videos/AAAAAAAAAAA', owner).expect(404);
    expect(missing.body).toEqual(responses[0].body);
  });

  test('slug-invalido-retorna-400-e-sem-token-401', async () => {
    await get('/videos/abc', owner).expect(400);

    for (const suffix of ['', '/stream', '/download']) {
      await get(`/videos/${slugReady}${suffix}`).expect(401);
    }
  });
});
