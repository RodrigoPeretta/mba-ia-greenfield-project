import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { StorageService } from './storage/storage.service';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  it('should resolve the full DI graph (DB, storage) without an HTTP layer', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    // No init(): bootstrap hooks would upsert the reconcile scheduler and start
    // consuming jobs against the shared dev DB. compile() already connects.

    expect(module.get(DataSource).isInitialized).toBe(true);
    expect(module.get(StorageService)).toBeInstanceOf(StorageService);
    // A standalone context has no HTTP adapter: nothing listens on a port.
    expect(module.get(HttpAdapterHost).httpAdapter).toBeUndefined();

    await module.close();
  }, 30000);
});
