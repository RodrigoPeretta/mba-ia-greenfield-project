import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import { videoObjectKeys } from '../storage/video-object-keys';
import type { PlaybackUrlResponseDto } from './dto/playback-url-response.dto';
import type { VideoDetailsResponseDto } from './dto/video-details-response.dto';
import { Video, VideoStatus } from './entities/video.entity';
import {
  VideoNotFoundException,
  VideoNotReadyException,
} from './videos.exceptions';

/** First printable ASCII code; below it (and DEL) are control characters. */
const FIRST_PRINTABLE_CODE = 0x20;
const DEL_CODE = 0x7f;
const MAX_ASCII_CODE = 0x7f;
/** Unicode combining diacritical marks, left apart by NFD ("ç" → "c" + U+0327). */
const COMBINING_MARK = /\p{M}/u;

/**
 * Owner-facing reads of a video by its unique slug. Playback bytes never go
 * through the API: the client gets signed URLs served by the storage.
 */
@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  /** Missing and someone else's video give the same 404, in a single query. */
  async findOwnBySlug(userId: string, slug: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { slug, channel: { user_id: userId } },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  async getDetails(
    userId: string,
    slug: string,
  ): Promise<VideoDetailsResponseDto> {
    const video = await this.findOwnBySlug(userId, slug);
    const thumbnailUrl =
      video.status === VideoStatus.READY && video.thumbnail_key
        ? await this.presign(video.thumbnail_key)
        : null;

    return {
      id: video.id,
      slug: video.slug,
      title: video.title,
      status: video.status,
      original_filename: video.original_filename,
      content_type: video.content_type,
      size_bytes: video.size_bytes,
      duration_ms: video.duration_ms,
      width: video.width,
      height: video.height,
      video_codec: video.video_codec,
      audio_codec: video.audio_codec,
      format_name: video.format_name,
      thumbnail_url: thumbnailUrl,
      failure_reason: video.failure_reason,
      created_at: video.created_at.toISOString(),
      processed_at: video.processed_at?.toISOString() ?? null,
    };
  }

  async getStreamUrl(
    userId: string,
    slug: string,
  ): Promise<PlaybackUrlResponseDto> {
    const video = await this.findOwnReady(userId, slug);
    return this.playbackUrl(videoObjectKeys(video.id).original);
  }

  async getDownloadUrl(
    userId: string,
    slug: string,
  ): Promise<PlaybackUrlResponseDto> {
    const video = await this.findOwnReady(userId, slug);
    return this.playbackUrl(
      videoObjectKeys(video.id).original,
      attachmentDisposition(video.original_filename),
    );
  }

  private async findOwnReady(userId: string, slug: string): Promise<Video> {
    const video = await this.findOwnBySlug(userId, slug);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private async playbackUrl(
    key: string,
    contentDisposition?: string,
  ): Promise<PlaybackUrlResponseDto> {
    return {
      url: await this.presign(key, contentDisposition),
      expires_in: this.config.playbackUrlTtlSeconds,
    };
  }

  /** Signed with the public client: the URL is handed to the browser. */
  private presign(key: string, contentDisposition?: string): Promise<string> {
    return this.storageService.presignGetObject(key, {
      audience: 'public',
      expiresIn: this.config.playbackUrlTtlSeconds,
      contentDisposition,
    });
  }
}

/**
 * Control characters and `"` would break (or inject into) the header value.
 * Header values are read as Latin-1, so a non-ASCII name also goes in the
 * RFC 6266 `filename*` (UTF-8, percent-encoded), with an ASCII `filename`
 * fallback: "programação.mp4" → filename="programacao.mp4" + filename*.
 */
export function attachmentDisposition(filename: string): string {
  const safe = [...filename]
    .filter((char) => {
      const code = char.codePointAt(0)!;
      return code >= FIRST_PRINTABLE_CODE && code !== DEL_CODE && char !== '"';
    })
    .join('');
  const ascii = toAsciiFallback(safe);
  if (ascii === safe) {
    return `attachment; filename="${safe}"`;
  }
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/** Strips diacritics ("ç" → "c"); any other non-ASCII character becomes "_". */
function toAsciiFallback(value: string): string {
  return [...value.normalize('NFD')]
    .filter((char) => !COMBINING_MARK.test(char))
    .map((char) => (char.codePointAt(0)! > MAX_ASCII_CODE ? '_' : char))
    .join('');
}

/** `encodeURIComponent` leaves `'()*` as-is, but RFC 5987 requires them encoded. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
