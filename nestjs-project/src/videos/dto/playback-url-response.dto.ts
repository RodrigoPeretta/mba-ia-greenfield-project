import { ApiProperty } from '@nestjs/swagger';

export class PlaybackUrlResponseDto {
  @ApiProperty({
    description:
      'Signed GET URL served by the object storage (supports Range/206)',
  })
  url: string;

  @ApiProperty({ example: 14400, description: 'URL lifetime in seconds' })
  expires_in: number;
}
