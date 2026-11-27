import { randomBytes } from 'crypto';
import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import {
  createConfirmedUser,
  createVideosE2eApp,
  type E2eUser,
  getVideoProcessingQueue,
  putToPresignedUrl,
  resetVideosState,
} from './helpers/videos-e2e.helpers';

interface CompleteBody {
  id?: string;
  slug?: string;
  status?: string;
  statusCode?: number;
  error?: string;
}

const bodyOf = (res: request.Response): CompleteBody =>
  res.body as CompleteBody;

const VIDEO_BYTES = 6291456;

describe('videos-upload-complete', () => {
  let app: INestApplication<App>;
  let videoRepository: Repository<Video>;
  let queue: Queue;
  let owner: E2eUser;
  let other: E2eUser;
  let videoId: string;
  let videoSlug: string;
  let etag: string;

  beforeAll(async () => {
    app = await createVideosE2eApp();
    videoRepository = app.get(DataSource).getRepository(Video);
    queue = getVideoProcessingQueue(app);
  });

  afterAll(async () => {
    await resetVideosState(app);
    await app.close();
  });

  beforeEach(async () => {
    await resetVideosState(app);
    owner = await createConfirmedUser(app, 'owner@example.com');
    other = await createConfirmedUser(app, 'other@example.com');

    const created = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        filename: 'aula.mp4',
        content_type: 'video/mp4',
        size_bytes: VIDEO_BYTES,
      })
      .expect(201);
    ({ id: videoId, slug: videoSlug } = created.body as {
      id: string;
      slug: string;
    });

    const urls = await request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/part-urls`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ part_numbers: [1] })
      .expect(200);
    const { parts } = urls.body as { parts: { url: string }[] };
    const response = await putToPresignedUrl(
      parts[0].url,
      randomBytes(VIDEO_BYTES),
    );
    expect(response.status).toBe(200);
    etag = response.headers.get('etag')!;
  });

  const complete = (body: object, user: E2eUser = owner) =>
    request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/complete`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send(body);
  const validBody = () => ({ parts: [{ part_number: 1, etag }] });
  const pendingJobs = async (): Promise<number> => {
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed');
    return counts.waiting + counts.active + counts.delayed;
  };

  // 1. Conclusão do upload e publicação do job

  it('conclui-upload-e-enfileira-processamento', async () => {
    const res = await complete(validBody()).expect(202);

    expect(bodyOf(res)).toEqual({
      id: videoId,
      slug: videoSlug,
      status: 'processing',
    });

    const video = await videoRepository.findOneByOrFail({ id: videoId });
    expect(video.status).toBe(VideoStatus.PROCESSING);
    expect(video.upload_id).toBeNull();
    expect(video.processing_started_at).toBeInstanceOf(Date);
    expect(video.size_bytes).toBe(VIDEO_BYTES);

    const job = await queue.getJob(videoId);
    expect(job).toBeDefined();
    expect(job!.name).toBe('process-video');
    expect(job!.data).toEqual({ videoId });
    expect(job!.opts.attempts).toBe(3);
  });

  it('conclusao-repetida-retorna-409-sem-novo-job', async () => {
    await complete(validBody()).expect(202);

    const res = await complete(validBody()).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_VIDEO_STATE');
    expect(await pendingJobs()).toBe(1);
  });

  // 2. Rejeições

  it('etag-divergente-retorna-422-e-mantem-draft', async () => {
    const res = await complete({
      parts: [{ part_number: 1, etag: '"00000000000000000000000000000000"' }],
    }).expect(422);

    expect(bodyOf(res).error).toBe('UPLOAD_INCOMPLETE');
    const video = await videoRepository.findOneByOrFail({ id: videoId });
    expect(video.status).toBe(VideoStatus.DRAFT);
    expect(video.upload_id).not.toBeNull();
    expect(await queue.getJob(videoId)).toBeUndefined();
  });

  it('lista-de-partes-vazia-retorna-400', async () => {
    const res = await complete({ parts: [] }).expect(400);

    expect(bodyOf(res).statusCode).toBe(400);
    const video = await videoRepository.findOneByOrFail({ id: videoId });
    expect(video.status).toBe(VideoStatus.DRAFT);
  });

  it('outro-usuario-recebe-404', async () => {
    const res = await complete(validBody(), other).expect(404);

    expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
    const video = await videoRepository.findOneByOrFail({ id: videoId });
    expect(video.status).toBe(VideoStatus.DRAFT);
    expect(await pendingJobs()).toBe(0);
  });
});
