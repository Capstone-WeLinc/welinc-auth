import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  InjectThrottlerStorage,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { coded } from '../errors';
import { requestMeta } from '../events/request-meta';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { DeletionService, type SelfCaller } from './deletion.service';
import {
  DeleteAccountDto,
  DeletionRequestDto,
  VerifyPasswordDto,
} from './deletion.dto';

import { ApiTags } from '@nestjs/swagger';
import {
  ApiErrorMap,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';
import {
  PASSWORD_CHECK,
  USER_TOKEN,
  VALIDATION,
} from '../../openapi/guard-errors';
/** AC-2: verify password takes at most 10 calls a minute per user. */
export const VERIFY_PASSWORD_LIMIT = { limit: 10, ttlMs: 60_000 };

/** AC-2: counts one password check for `userId` (both route families, spec 0013), or 429. */
export async function countPasswordCheck(
  storage: ThrottlerStorage,
  userId: string,
  res: Response,
): Promise<void> {
  const hit = await storage.increment(
    `verify-password:${userId}`,
    VERIFY_PASSWORD_LIMIT.ttlMs,
    VERIFY_PASSWORD_LIMIT.limit,
    0,
    'verify-password',
  );
  if (hit.totalHits > VERIFY_PASSWORD_LIMIT.limit) {
    res.setHeader(
      'Retry-After',
      String(Math.max(1, Math.ceil(hit.timeToExpire))),
    );
    throw coded(
      HttpStatus.TOO_MANY_REQUESTS,
      'RATE_LIMITED',
      'Too many password checks. Wait a minute and try again.',
    );
  }
}

type SelfRequest = Pick<Request, 'ip' | 'headers'> & {
  user: { sub: string; sid: string };
};

const self = (req: SelfRequest): SelfCaller => ({
  sub: req.user.sub,
  sid: req.user.sid,
  meta: requestMeta(req),
});

/**
 * Spec 0012: password recheck and account deletion requests. User tokens only: a service token
 * gets 403 WRONG_TOKEN_USE from the guards (no route here takes a service scope).
 */
@ApiTags('Account Deletion')
@ApiUserToken()
@ApiGenericErrors()
@Controller('auth')
export class DeletionController {
  constructor(
    private readonly deletion: DeletionService,
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
  ) {}

  @UseGuards(JwtAuthGuard)
  @ApiErrorMap(VALIDATION, USER_TOKEN, PASSWORD_CHECK, {
    400: ['VALIDATION_FAILED'],
    403: ['NOT_AN_ADMIN'],
    429: ['RATE_LIMITED'],
  })
  @Post('profile/verify-password')
  @HttpCode(HttpStatus.OK)
  async verifyPassword(
    @Req() req: SelfRequest,
    @Body() dto: VerifyPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    await countPasswordCheck(this.storage, req.user.sub, res);
    return this.deletion.verifyPassword(self(req), dto.password, dto.purpose);
  }

  /**
   * The person deletes their own account at once, with their password (web and phone). Every
   * session ends, so the app clears its tokens and shows that the account is deleted.
   */
  @UseGuards(JwtAuthGuard)
  @ApiErrorMap(VALIDATION, USER_TOKEN, PASSWORD_CHECK, {
    400: ['VALIDATION_FAILED'],
    409: ['IS_SUITE_ADMIN', 'LAST_ADMIN'],
    429: ['RATE_LIMITED'],
  })
  @Post('profile/delete-account')
  @HttpCode(HttpStatus.OK)
  async deleteAccount(
    @Req() req: SelfRequest,
    @Body() dto: DeleteAccountDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ deletedAt: string }> {
    await countPasswordCheck(this.storage, req.user.sub, res);
    return this.deletion.deleteOwnAccount(self(req), dto.password);
  }

  /** Deprecated: kept for older app builds; it now deletes at once, like `delete-account`. */
  @UseGuards(JwtAuthGuard)
  @ApiErrorMap(VALIDATION, USER_TOKEN, {
    400: ['VALIDATION_FAILED'],
    403: ['REAUTH_REQUIRED'],
    409: ['IS_SUITE_ADMIN', 'LAST_ADMIN'],
  })
  @Post('profile/deletion-request')
  @HttpCode(HttpStatus.CREATED)
  request(@Req() req: SelfRequest, @Body() dto: DeletionRequestDto) {
    return this.deletion.request(self(req), dto.reauthToken, dto.reason);
  }

  @UseGuards(JwtAuthGuard)
  @ApiErrorMap(USER_TOKEN)
  @Get('profile/deletion-request')
  own(@Req() req: SelfRequest) {
    return this.deletion.own(req.user.sub);
  }

  @UseGuards(JwtAuthGuard)
  @ApiErrorMap(USER_TOKEN)
  @Delete('profile/deletion-request')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(@Req() req: SelfRequest): Promise<void> {
    await this.deletion.cancel(self(req));
  }
}
