import { execFile } from 'child_process';
import { promisify } from 'util';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import mediaConfig from '../config/media.config';
import {
  FFMPEG_BINARY,
  FFMPEG_TRANSIENT_INPUT_ERRORS,
  FFPROBE_BINARY,
  PROBE_MAX_BUFFER_BYTES,
  THUMBNAIL_MAX_BUFFER_BYTES,
  THUMBNAIL_TAIL_MARGIN_SECONDS,
  THUMBNAIL_POSITION_RATIO,
  THUMBNAIL_WIDTH_PX,
} from './media.constants';
import { InvalidMediaError } from './media.errors';

const execFileAsync = promisify(execFile);

export interface MediaMetadata {
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  audio_codec: string | null;
  format_name: string | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string };
}

/**
 * Native ffprobe/ffmpeg calls. Media is always read from a (signed) URL, so the
 * original video is never copied to the worker's local disk.
 */
@Injectable()
export class MediaService {
  constructor(
    @Inject(mediaConfig.KEY)
    private readonly config: ConfigType<typeof mediaConfig>,
  ) {}

  async probe(url: string): Promise<MediaMetadata> {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        FFPROBE_BINARY,
        [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          url,
        ],
        {
          timeout: this.config.probeTimeoutMs,
          maxBuffer: PROBE_MAX_BUFFER_BYTES,
        },
      ));
    } catch (error) {
      // A non-zero exit code means "unreadable media" unless stderr shows the
      // input could not be fetched (storage HTTP error, network). A timeout
      // (killed by signal) or a missing binary is transient too: retryable.
      if (hasExitCode(error) && !isTransientInputFailure(error)) {
        throw new InvalidMediaError('ffprobe could not read the file', {
          cause: error,
        });
      }
      throw error;
    }

    let output: FfprobeOutput;
    try {
      output = JSON.parse(stdout) as FfprobeOutput;
    } catch (error) {
      throw new InvalidMediaError('ffprobe output is not valid JSON', {
        cause: error,
      });
    }

    const streams = output.streams ?? [];
    const video = streams.find((s) => s.codec_type === 'video');
    if (!video) {
      throw new InvalidMediaError('no video stream');
    }
    const audio = streams.find((s) => s.codec_type === 'audio');

    return {
      duration_ms: toMilliseconds(output.format?.duration ?? video.duration),
      width: video.width ?? null,
      height: video.height ?? null,
      video_codec: video.codec_name ?? null,
      audio_codec: audio?.codec_name ?? null,
      format_name: output.format?.format_name ?? null,
    };
  }

  /** Frame position in seconds: 10% of the duration, clamped to [0, duration − 0.1s]. */
  thumbnailTimestamp(durationMs: number | null): number {
    const durationSeconds = Math.max(0, (durationMs ?? 0) / 1000);
    const latest = Math.max(0, durationSeconds - THUMBNAIL_TAIL_MARGIN_SECONDS);
    return Math.min(durationSeconds * THUMBNAIL_POSITION_RATIO, latest);
  }

  /** Single JPEG frame, THUMBNAIL_WIDTH_PX wide, streamed through stdout. */
  async extractThumbnail(url: string, atSeconds: number): Promise<Buffer> {
    const { stdout } = await execFileAsync(
      FFMPEG_BINARY,
      [
        '-v',
        'error',
        '-ss',
        atSeconds.toFixed(3),
        '-i',
        url,
        '-frames:v',
        '1',
        '-vf',
        `scale=${THUMBNAIL_WIDTH_PX}:-2`,
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        'pipe:1',
      ],
      {
        encoding: 'buffer',
        timeout: this.config.thumbnailTimeoutMs,
        maxBuffer: THUMBNAIL_MAX_BUFFER_BYTES,
      },
    );
    return stdout;
  }
}

function hasExitCode(error: unknown): boolean {
  // execFile errors carry the exit code as a number, or a string errno ('ENOENT').
  // Structural check on purpose: child_process errors come from Node's own realm,
  // so `instanceof Error` is not reliable across realms (e.g. Jest sandbox).
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'number'
  );
}

function isTransientInputFailure(error: unknown): boolean {
  // execFile attaches stderr as a string (default encoding) or a Buffer.
  const raw = (error as { stderr?: unknown }).stderr;
  const stderr =
    typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString() : '';
  return FFMPEG_TRANSIENT_INPUT_ERRORS.some((fragment) =>
    stderr.includes(fragment),
  );
}

function toMilliseconds(seconds: string | undefined): number | null {
  if (seconds === undefined) return null;
  const value = Number(seconds);
  return Number.isFinite(value) ? Math.round(value * 1000) : null;
}
