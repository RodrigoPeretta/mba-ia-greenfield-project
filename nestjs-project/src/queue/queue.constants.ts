export const VIDEO_PROCESSING_QUEUE = 'video-processing';

export const VIDEO_JOBS = {
  PROCESS_VIDEO: 'process-video',
  RECONCILE_VIDEOS: 'reconcile-videos',
} as const;

/** Periodic reconciliation (re-enqueue stale processing, drop abandoned drafts). */
export const RECONCILE_VIDEOS_SCHEDULER = {
  ID: 'reconcile-videos',
  EVERY_MS: 900000,
} as const;
