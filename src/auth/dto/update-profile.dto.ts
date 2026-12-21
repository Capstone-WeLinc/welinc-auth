import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { Trim } from './trim';

/** No `email`: your own email changes through `/auth/profile/email` (spec 0009, AC-20). */
export class UpdateProfileDto {
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100, { message: 'Name must be 100 characters or fewer' })
  name?: string;

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(100, { message: 'Contact must be 100 characters or fewer' })
  contact?: string;
}
