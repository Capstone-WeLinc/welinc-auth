import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  ParseUUIDPipe,
  ParseFilePipe,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  InjectThrottlerStorage,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { SystemType } from '@prisma/client';
import type { Request, Response } from 'express';
import { countLookupCall } from './lookup-limit';
import { AuthService, type OptionalCaller } from './auth.service';
import { DeletionService } from './deletion/deletion.service';
import { CreateUserDto } from './dto/create-user.dto';
import { ListUsersQueryDto } from './dto/list-users.query.dto';
import { LookupUsersQueryDto } from './dto/lookup-users.query.dto';
import { SetUserStatusDto } from './dto/set-user-status.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { OtpResetPasswordDto } from './dto/otp-reset-password.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { requestMeta } from './events/request-meta';
import { ReauthBodyDto } from './dto/reauth-body.dto';
import type { AdminCaller } from './user-scope';
import {
  StartEmailChangeDto,
  VerifyEmailChangeDto,
} from './dto/email-verification.dto';
import { countCodeCall } from './codes/address-limit';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from './guards/optional-jwt-auth.guard';
import { SystemAdmin } from './decorators/system-admin.decorator';
import type { Caller } from './guards/request-authenticator';

import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  ApiErrorMap,
  ApiGenericErrors,
  ApiUserToken,
} from '../openapi/decorators';
import {
  CODE_ROUTE_LIMIT,
  CODE_MAIL,
  NOT_FOUND,
  PASSWORD_CHECK,
  SYSTEM_ADMIN,
  USER_TOKEN,
  VALIDATION,
} from '../openapi/guard-errors';
import { MeResponse } from './me.response';
/**
 * The signed in admin, as the change record names them (spec 0009, AC-19, AC-20), plus the
 * system their request resolved to, which scopes every admin user endpoint (spec 0011, AC-26).
 */
type AdminRequest = Pick<Request, 'ip' | 'headers'> & {
  user: { sub: string; email: string; system: SystemType; sid: string };
};
/** A signed in person acting on their own account, with where the request came from. */
type SelfRequest = Pick<Request, 'ip' | 'headers'> & { user: { sub: string } };

/** Spec 0011, AC-3: the admin's address and device go on every change event they make. */
const actorOf = (req: AdminRequest): AdminCaller => ({
  id: req.user.sub,
  email: req.user.email,
  system: req.user.system,
  sid: req.user.sid,
  meta: requestMeta(req),
});

@ApiTags('Accounts')
@ApiGenericErrors()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly deletion: DeletionService,
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
  ) {}

  // Public; an admin's token, when sent, records the reset as theirs and sees the send limits
  // (spec 0009, AC-13). 10 calls a minute per address on all three code routes (AC-6).
  @UseGuards(OptionalJwtAuthGuard)
  @ApiErrorMap(VALIDATION, CODE_ROUTE_LIMIT, CODE_MAIL, {
    403: ['ADMIN_CODE_REQUIRED', 'REAUTH_REQUIRED'],
  })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(
    @Body() dto: ForgotPasswordDto,
    @Req() req: Request & { user?: OptionalCaller },
    @Res({ passthrough: true }) res: Response,
  ) {
    await countCodeCall(this.storage, 'code-public', req, res);
    return this.authService.forgotPassword(
      dto.email,
      req.user ?? null,
      requestMeta(req),
      dto.reauthToken,
    );
  }

  @ApiErrorMap(VALIDATION, CODE_ROUTE_LIMIT)
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(
    @Body() dto: VerifyOtpDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await countCodeCall(this.storage, 'code-public', req, res);
    return this.authService.verifyOtp(dto.email, dto.otp, requestMeta(req));
  }

  @ApiErrorMap(VALIDATION, CODE_ROUTE_LIMIT)
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPasswordOtp(
    @Body() dto: OtpResetPasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await countCodeCall(this.storage, 'code-public', req, res);
    return this.authService.otpResetPassword(
      dto.email,
      dto.otp,
      dto.newPassword,
      requestMeta(req),
    );
  }

  // Spec 0004, AC-17: only the roles of the token's system (`aud`), whatever the query says
  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(USER_TOKEN, NOT_FOUND)
  @ApiOkResponse({ type: MeResponse })
  @Get('me')
  me(@Req() req: { user: { sub: string; system: SystemType } }) {
    return this.authService.getCurrentUser(req.user.sub, req.user.system);
  }

  // Admins of the token's system only. Backends read people through /auth/directory, so a
  // service token here gets 403 WRONG_TOKEN_USE (spec 0005, AC-9)
  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, { 400: ['UNKNOWN_ROLE'] })
  @Get('users')
  listUsers(@Query() query: ListUsersQueryDto, @Req() req: { user: Caller }) {
    return this.authService.listUsers(query, { system: req.user.system });
  }

  // Suite spec 0014, AC-9: 30 a minute per admin, one counter with the cookie route
  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, { 429: ['RATE_LIMITED', null] })
  @Get('users/lookup')
  async lookupUsers(
    @Query() query: LookupUsersQueryDto,
    @Req() req: AdminRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await countLookupCall(this.storage, req.user.sub, res);
    return this.authService.lookupUsers(query.q, actorOf(req));
  }

  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, {
    400: ['UNKNOWN_ROLE'],
    403: ['REAUTH_REQUIRED', null],
    409: ['ACCOUNT_EXISTS', 'ROLE_LIMIT', 'SUITE_ADMIN_NO_ROLES', null],
  })
  @Post('users')
  createUser(@Body() dto: CreateUserDto, @Req() req: AdminRequest) {
    return this.authService.createUser(dto, actorOf(req));
  }

  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, NOT_FOUND, {
    400: ['UNKNOWN_ROLE'],
    403: ['REAUTH_REQUIRED', 'SUITE_ADMIN_SELF_ONLY', null],
    409: [
      'EMAIL_TAKEN',
      'IS_SUITE_ADMIN',
      'LAST_ADMIN',
      'ROLE_LIMIT',
      'SELF_EMAIL',
      'SUITE_ADMIN_NO_ROLES',
      'TEMPORARY_ROLE',
      'USE_STATUS_ROUTE',
      null,
    ],
  })
  @Patch('users/:id')
  updateUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserDto,
    @Req() req: AdminRequest,
  ) {
    return this.authService.updateUser(id, dto, actorOf(req));
  }

  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, NOT_FOUND, {
    400: ['UNKNOWN_ROLE'],
    403: ['REAUTH_REQUIRED'],
    409: ['IS_SUITE_ADMIN', 'LAST_ADMIN', 'ROLE_LIMIT', null],
  })
  @Patch('users/:id/status')
  updateUserStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetUserStatusDto,
    @Req() req: AdminRequest,
  ) {
    return this.authService.updateUserStatus(id, dto, actorOf(req));
  }

  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, NOT_FOUND, {
    403: [null],
    409: ['IS_SUITE_ADMIN', 'LAST_ADMIN', null],
  })
  @Delete('users/:id')
  async deleteUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AdminRequest,
  ) {
    const actor = actorOf(req);
    const result = await this.authService.deleteUser(id, actor);
    // Spec 0012, AC-13: the AC-10 emails, after the commit
    await this.deletion.notifyAdminDelete(id, actor);
    return result;
  }

  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, NOT_FOUND, { 409: ['NOT_RESTORABLE'] })
  @Post('users/:id/restore')
  @HttpCode(HttpStatus.OK)
  async restoreUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AdminRequest,
  ) {
    // Spec 0012, AC-14: the person is told after the commit
    const user = await this.authService.restoreUser(id, actorOf(req));
    await this.deletion.notifyRestored(id);
    return user;
  }

  // Spec 0013, AC-14b: an admin account needs `reauthToken` in the body
  @SystemAdmin()
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, SYSTEM_ADMIN, NOT_FOUND, {
    403: ['REAUTH_REQUIRED'],
  })
  @Patch('users/:id/unlock')
  unlockUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AdminRequest,
    @Body() dto: ReauthBodyDto,
  ) {
    return this.authService.unlockUser(id, actorOf(req), dto.reauthToken);
  }

  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, USER_TOKEN, NOT_FOUND)
  @Patch('profile')
  updateOwnProfile(@Req() req: SelfRequest, @Body() dto: UpdateProfileDto) {
    return this.authService.updateOwnProfile(
      req.user.sub,
      dto,
      requestMeta(req),
    );
  }

  // Spec 0009, AC-17 to AC-19: your own email changes only after the new address is confirmed
  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, USER_TOKEN, NOT_FOUND, PASSWORD_CHECK, CODE_MAIL, {
    400: ['SAME_EMAIL'],
    409: ['EMAIL_TAKEN'],
  })
  @Post('profile/email')
  @HttpCode(HttpStatus.OK)
  startEmailChange(
    @Req() req: SelfRequest & { user: { sid: string } },
    @Body() dto: StartEmailChangeDto,
  ) {
    return this.authService.startEmailChange(
      req.user.sub,
      dto,
      req.user.sid,
      requestMeta(req),
    );
  }

  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, USER_TOKEN, {
    400: ['CODE_EXPIRED', 'INVALID_CODE'],
    409: ['EMAIL_TAKEN'],
  })
  @Post('profile/email/verify')
  @HttpCode(HttpStatus.OK)
  verifyEmailChange(
    @Req() req: SelfRequest,
    @Body() dto: VerifyEmailChangeDto,
  ) {
    return this.authService.verifyEmailChange(
      req.user.sub,
      dto.code,
      requestMeta(req),
    );
  }

  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(USER_TOKEN)
  @Delete('profile/email')
  @HttpCode(HttpStatus.NO_CONTENT)
  cancelEmailChange(@Req() req: { user: { sub: string } }) {
    return this.authService.cancelEmailChange(req.user.sub);
  }

  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, USER_TOKEN, NOT_FOUND, PASSWORD_CHECK)
  @Patch('profile/password')
  changeOwnPassword(
    @Req() req: SelfRequest & { user: { sid: string } },
    @Body() dto: ChangePasswordDto,
  ) {
    return this.authService.changeOwnPassword(
      req.user.sub,
      dto,
      req.user.sid,
      requestMeta(req),
    );
  }

  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(VALIDATION, USER_TOKEN, NOT_FOUND, { 413: [null] })
  @Post('profile/picture')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
      fileFilter: (_req, file, cb) => {
        const allowed = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
        const ext = file.originalname.toLowerCase().split('.').pop();
        if (!ext || !allowed.includes(`.${ext}`)) {
          // A plain Error here would answer 500 (S17).
          return cb(
            new BadRequestException('Only image files are allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  uploadProfilePicture(
    @Req() req: SelfRequest,
    // 400 when no file is sent, before the service reads it (S17).
    @UploadedFile(new ParseFilePipe())
    file: {
      originalname: string;
      buffer: Buffer;
      size: number;
      mimetype: string;
    },
  ) {
    return this.authService.uploadProfilePicture(
      req.user.sub,
      file,
      requestMeta(req),
    );
  }

  /** Suite spec 0021, AC-3. */
  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(USER_TOKEN, NOT_FOUND)
  @Delete('profile/picture')
  removeProfilePicture(@Req() req: SelfRequest) {
    return this.authService.removeProfilePicture(
      req.user.sub,
      requestMeta(req),
    );
  }

  @UseGuards(JwtAuthGuard)
  @ApiUserToken()
  @ApiErrorMap(USER_TOKEN, NOT_FOUND)
  @Get('profile/summary')
  getProfileSummary(@Req() req: { user: { sub: string } }) {
    return this.authService.getProfileSummary(req.user.sub);
  }
}
