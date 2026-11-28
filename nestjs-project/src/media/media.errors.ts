/**
 * Worker-domain error (not HTTP): the input is not a readable video. Retrying
 * cannot fix it, so the processor turns it into a terminal `INVALID_MEDIA`.
 */
export class InvalidMediaError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`Invalid media: ${reason}`, options);
    this.name = 'InvalidMediaError';
  }
}
