import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import { QueueModule } from './queue.module';
import { VIDEO_PROCESSING_QUEUE } from './queue.constants';

describe('QueueModule', () => {
  it('should give registered queues the broker connection and prefix from the queue config', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [queueConfig] }),
        QueueModule,
        BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
      ],
    }).compile();

    const queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    // Without the shared config a queue silently falls back to localhost:6379.
    expect(queue.opts.connection).toMatchObject({
      host: process.env.QUEUE_HOST ?? 'valkey',
      port: Number(process.env.QUEUE_PORT ?? 6379),
    });
    expect(queue.opts.prefix).toBe(process.env.QUEUE_PREFIX);
    await module.close();
  });
});
