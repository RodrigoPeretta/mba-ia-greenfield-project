import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

/** Video worker entrypoint: a standalone application context, no HTTP server. */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // Closes queue, storage and DB connections on SIGTERM/SIGINT (docker compose stop).
  app.enableShutdownHooks();
  new Logger('VideoWorker').log('Video worker started');
}
void bootstrap();
