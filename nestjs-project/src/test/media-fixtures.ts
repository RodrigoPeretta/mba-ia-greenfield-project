import { execFile } from 'child_process';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** 3s 1920x1080 test video (no audio track) built with ffmpeg's `testsrc`. */
export async function generateTestVideo(): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'media-fixture-'));
  const file = join(dir, 'testsrc.mp4');
  try {
    await execFileAsync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=3:size=1920x1080:rate=25',
      '-pix_fmt',
      'yuv420p',
      file,
    ]);
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Plain text that no demuxer accepts, to be stored under a video key/type. */
export const NOT_A_VIDEO = Buffer.from(
  'this is plain text, not a video\n'.repeat(100),
);

/** Width from the JPEG start-of-frame marker (SOF0..SOF2). */
export function jpegWidth(jpeg: Buffer): number {
  for (let i = 2; i < jpeg.length - 9; i++) {
    if (jpeg[i] === 0xff && jpeg[i + 1] >= 0xc0 && jpeg[i + 1] <= 0xc2) {
      return jpeg.readUInt16BE(i + 7);
    }
  }
  throw new Error('no SOF marker found');
}
