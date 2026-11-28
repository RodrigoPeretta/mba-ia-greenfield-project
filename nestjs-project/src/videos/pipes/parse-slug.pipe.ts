import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { VIDEO_SLUG_PATTERN } from '../slug.util';

/** Validates the `:slug` route param: exactly 11 base64url characters. */
@Injectable()
export class ParseSlugPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!VIDEO_SLUG_PATTERN.test(value)) {
      throw new BadRequestException(
        'slug must be 11 characters of A-Z, a-z, 0-9, "_" or "-"',
      );
    }
    return value;
  }
}
