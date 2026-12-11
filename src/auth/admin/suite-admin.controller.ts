import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Allow, IsString, IsUUID, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { requestMeta } from '../events/request-meta';
import { PortalCsrfGuard } from '../sessions/csrf';
import { notSuiteAdmin } from './admin-errors';
import { AdminReportService } from './admin-report.service';
import {
  AdminSessionGuard,
  portalAdmin,
  type AdminRequest,
  type PortalAdmin,
} from './admin-session.guard';
import { SuiteAdminsService } from './suite-admins.service';

import { ApiTags } from '@nestjs/swagger';
import {
  ApiCookieRoute,
  ApiErrorMap,
  ApiGenericErrors,
  ApiSsoCookie,
} from '../../openapi/decorators';
import {
  ADMIN_SESSION,
  CSRF,
  NOT_FOUND,
  VALIDATION,
} from '../../openapi/guard-errors';
// Spec 0013, AC-1, AC-2, AC-9 to AC-11, AC-19: the suite admin routes. Reasons, hours and the
// reauth token are checked by the services, so their errors match the spec's codes.

export class AddSuiteAdminDto {
  @IsUUID()
  userId!: string;

  @IsString()
  @MaxLength(2000)
  reason!: string;

  @Allow()
  reauthToken?: string;
}

export class RemoveSuiteAdminDto {
  @IsString()
  @MaxLength(2000)
  reason!: string;

  @Allow()
  reauthToken?: string;
}

function suiteOnly(req: AdminRequest): PortalAdmin {
  const caller = portalAdmin(req);
  if (!caller.standing.suiteAdmin) throw notSuiteAdmin();
  return caller;
}

const token = (value: unknown) =>
  typeof value === 'string' ? value : undefined;

/** Cookie authenticated like every `/auth/admin/*` route, each needing the code (AC-6). */
@ApiTags('Portal Suite Admins')
@ApiSsoCookie()
@ApiGenericErrors()
@Controller('auth/admin')
@UseGuards(AdminSessionGuard)
export class SuiteAdminController {
  constructor(
    private readonly suiteAdmins: SuiteAdminsService,
    private readonly reports: AdminReportService,
  ) {}

  @ApiErrorMap(ADMIN_SESSION, { 403: ['NOT_SUITE_ADMIN'] })
  @Get('suite-admins')
  async list(
    @Req() req: AdminRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    suiteOnly(req);
    return { items: await this.suiteAdmins.list() };
  }

  @ApiCookieRoute()
  @ApiErrorMap(VALIDATION, ADMIN_SESSION, CSRF, NOT_FOUND, {
    400: ['VALIDATION_FAILED'],
    403: ['NOT_SUITE_ADMIN', 'REAUTH_REQUIRED'],
    409: [
      'ALREADY_SUITE_ADMIN',
      'HOLDS_SYSTEM_ROLES',
      'NOT_ELIGIBLE',
      'SUITE_ADMIN_LIMIT',
      'SUITE_ADMIN_NO_ROLES',
    ],
  })
  @Post('suite-admins')
  @UseGuards(PortalCsrfGuard)
  add(@Body() dto: AddSuiteAdminDto, @Req() req: AdminRequest) {
    const caller = suiteOnly(req);
    return this.suiteAdmins.add(
      { id: caller.userId, sid: caller.sid, meta: requestMeta(req) },
      {
        userId: dto.userId,
        reason: dto.reason,
        reauthToken: token(dto.reauthToken),
      },
    );
  }

  /** A `POST`, since some clients drop `DELETE` bodies (AC-2). */
  @ApiCookieRoute()
  @ApiErrorMap(VALIDATION, ADMIN_SESSION, CSRF, NOT_FOUND, {
    400: ['VALIDATION_FAILED'],
    403: ['NOT_SUITE_ADMIN', 'REAUTH_REQUIRED'],
    409: ['LAST_SUITE_ADMIN', 'SELF_ROLE'],
  })
  @Post('suite-admins/:userId/remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PortalCsrfGuard)
  async remove(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: RemoveSuiteAdminDto,
    @Req() req: AdminRequest,
  ): Promise<void> {
    const caller = suiteOnly(req);
    await this.suiteAdmins.remove(
      { id: caller.userId, sid: caller.sid, meta: requestMeta(req) },
      userId,
      { reason: dto.reason, reauthToken: token(dto.reauthToken) },
    );
  }

  @ApiErrorMap(ADMIN_SESSION, { 403: ['NOT_SUITE_ADMIN'] })
  @Get('report')
  report(@Req() req: AdminRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    suiteOnly(req);
    return this.reports.report();
  }
}
