import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class SetUserStatusDto {
  @IsBoolean()
  isActive!: boolean;

  /** Needed when reactivating gives the admin role back (spec 0013, AC-14a). */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reauthToken?: string;
}
