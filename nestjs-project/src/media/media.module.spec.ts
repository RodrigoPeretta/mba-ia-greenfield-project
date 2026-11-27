import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import mediaConfig from '../config/media.config';
import { MediaModule } from './media.module';
import { MediaService } from './media.service';

describe('MediaModule', () => {
  it('should compile and expose MediaService', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [mediaConfig] }),
        MediaModule,
      ],
    }).compile();

    expect(module.get(MediaService)).toBeInstanceOf(MediaService);
    await module.close();
  });
});
