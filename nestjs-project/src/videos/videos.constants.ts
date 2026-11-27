export const VIDEO_CONTENT_TYPE_PATTERN = /^video\/[\w.+-]+$/;
export const VIDEO_TITLE_MAX_LENGTH = 100;
export const VIDEO_SLUG_MAX_ATTEMPTS = 3;
export const PG_UNIQUE_VIOLATION = '23505';
export const VIDEO_SLUG_COLUMN = 'slug';

/** Terminal processing reasons stored in `videos.failure_reason` (not HTTP errors). */
export const VIDEO_FAILURE_REASONS = {
  INVALID_MEDIA: 'INVALID_MEDIA',
  PROCESSING_FAILED: 'PROCESSING_FAILED',
} as const;

export type VideoFailureReason =
  (typeof VIDEO_FAILURE_REASONS)[keyof typeof VIDEO_FAILURE_REASONS];

export const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';
