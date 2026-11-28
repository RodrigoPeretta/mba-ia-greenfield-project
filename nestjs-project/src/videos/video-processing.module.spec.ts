import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import databaseConfig from '../config/database.config';
import mediaConfig from '../config/media.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { QueueModule } from '../queue/queue.module';
import { Video } from './entities/video.entity';
import { VideoProcessingModule } from './video-processing.module';
import { VideoProcessingProcessor } from './video-processing.processor';
import { VideoProcessingService } from './video-processing.service';
import { VideoReconciliationService } from './video-reconciliation.service';

describe('VideoProcessingModule', () => {
  it('should compile with autoLoadEntities and resolve the processor and service', async () => {
    // Same root TypeORM setup as the worker: only entities registered via
    // forFeature are known, so the Video → Channel → User graph must resolve.
    const db = databaseConfig();
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, mediaConfig, queueConfig, videosConfig],
        }),
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: db.host,
          port: db.port,
          username: db.username,
          password: db.password,
          database: db.name,
          autoLoadEntities: true,
          synchronize: false,
        }),
        QueueModule,
        VideoProcessingModule,
      ],
    }).compile();

    expect(module.get(VideoProcessingService)).toBeInstanceOf(
      VideoProcessingService,
    );
    expect(module.get(VideoProcessingProcessor)).toBeInstanceOf(
      VideoProcessingProcessor,
    );
    expect(module.get(VideoReconciliationService)).toBeInstanceOf(
      VideoReconciliationService,
    );
    expect(module.get(DataSource).getMetadata(Video).relations).toHaveLength(1);
    await module.close();
  }, 30000);
});
