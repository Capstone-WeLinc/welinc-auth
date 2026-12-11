import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * The first sign in with a temporary password (`/auth/login/set-password`). The password rule is
 * checked in `AuthService.setFirstPassword`, so a weak one answers 400 `WEAK_PASSWORD`.
 */
export class SetFirstPasswordDto {
  @IsEmail()
  email!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  temporaryPassword!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  newPassword!: string;
}

/** The phone app's version: the same fields plus the mobile login's client and device. */
export class MobileSetFirstPasswordDto extends SetFirstPasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  clientId!: string;

  @IsString()
  @MaxLength(200)
  deviceName!: string;
}

/** `/auth/login` and `/auth/mobile/login` answer this for a live temporary password (no session). */
export type SetPasswordStep = {
  status: 'SET_PASSWORD_REQUIRED';
  email: string;
};
