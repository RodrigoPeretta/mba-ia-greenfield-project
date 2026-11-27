import { registerAs } from '@nestjs/config';

export default registerAs('media', () => ({
  probeTimeoutMs: parseInt(process.env.MEDIA_PROBE_TIMEOUT_MS || '600000', 10),
  thumbnailTimeoutMs: parseInt(
    process.env.MEDIA_THUMBNAIL_TIMEOUT_MS || '120000',
    10,
  ),
}));
