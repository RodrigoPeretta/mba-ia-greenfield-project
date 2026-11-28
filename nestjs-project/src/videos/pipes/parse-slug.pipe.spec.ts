import { BadRequestException } from '@nestjs/common';
import { generateVideoSlug } from '../slug.util';
import { ParseSlugPipe } from './parse-slug.pipe';

describe('ParseSlugPipe', () => {
  const pipe = new ParseSlugPipe();

  it.each(['dQw4w9WgXcQ', 'AAAAAAAAAAA', 'a_b-c_d-e_f', generateVideoSlug()])(
    'should accept the 11-char base64url slug %s unchanged',
    (slug) => {
      expect(pipe.transform(slug)).toBe(slug);
    },
  );

  it.each([
    ['too short', 'abc'],
    ['too long', 'dQw4w9WgXcQx'],
    ['empty', ''],
    ['"+" (base64, not base64url)', 'dQw4w9WgXc+'],
    ['"/"', 'dQw4w9WgXc/'],
    ['"="', 'dQw4w9WgXc='],
    ['a dot', 'dQw4w9WgXc.'],
    ['a uuid', '5f6b1d7e-1b1a-4c55-9f0c-1f5e2d3c4b5a'],
  ])('should reject %s', (_label, slug) => {
    expect(() => pipe.transform(slug)).toThrow(BadRequestException);
  });
});
