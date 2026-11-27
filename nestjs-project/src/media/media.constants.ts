export const FFPROBE_BINARY = 'ffprobe';
export const FFMPEG_BINARY = 'ffmpeg';

/** Thumbnail frame at 10% of the video, never closer than 0.1s to its end. */
export const THUMBNAIL_POSITION_RATIO = 0.1;
export const THUMBNAIL_TAIL_MARGIN_SECONDS = 0.1;
export const THUMBNAIL_WIDTH_PX = 1280;

/**
 * ffmpeg/ffprobe stderr fragments that mean the *input could not be fetched*
 * (HTTP status from the storage, network failure), not that the media is bad.
 * These failures are transient and must stay retryable.
 */
export const FFMPEG_TRANSIENT_INPUT_ERRORS = [
  'Server returned',
  'Connection refused',
  'Connection timed out',
  'Connection reset',
  'Failed to resolve hostname',
  'Network is unreachable',
] as const;

export const PROBE_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
export const THUMBNAIL_MAX_BUFFER_BYTES = 20 * 1024 * 1024;
