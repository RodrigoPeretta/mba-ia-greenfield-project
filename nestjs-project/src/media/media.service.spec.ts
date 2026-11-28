import { Test } from '@nestjs/testing';
import mediaConfig from '../config/media.config';
import { MediaService } from './media.service';

describe('MediaService', () => {
  let service: MediaService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        MediaService,
        {
          provide: mediaConfig.KEY,
          useValue: { probeTimeoutMs: 1000, thumbnailTimeoutMs: 1000 },
        },
      ],
    }).compile();
    service = module.get(MediaService);
  });

  describe('thumbnailTimestamp', () => {
    it('should pick the frame at 10% of the duration', () => {
      expect(service.thumbnailTimestamp(60_000)).toBeCloseTo(6);
    });

    it('should stay inside the video for short videos (< 1s)', () => {
      expect(service.thumbnailTimestamp(500)).toBeCloseTo(0.05);
    });

    it('should clamp to the start when 10% would land in the last 0.1s', () => {
      // 10% of 0.08s = 0.008s, but duration − 0.1s is negative → clamp to 0.
      expect(service.thumbnailTimestamp(80)).toBe(0);
    });

    it('should return 0 for a zero or unknown duration', () => {
      expect(service.thumbnailTimestamp(0)).toBe(0);
      expect(service.thumbnailTimestamp(null)).toBe(0);
    });
  });
});
