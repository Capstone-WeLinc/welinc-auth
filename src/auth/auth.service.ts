import { portalHostOf } from '../shared/portal-host';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import * as dns from 'dns';
import {
  AccountEventType,
  DeletionRequestStatus,
  Prisma,
  ReauthPurpose,
  SessionEndReason,
  SystemType,
  VerificationPurpose,
} from '@prisma/client';
import { AccountEventsService } from './events/account-events.service';
import { deletePicture, imageEnding, savePicture } from './profile-pictures';
import {
  DELETION_REQUEST_REASON,
  PasswordCheckReason,
  SignInFailReason,
} from './events/event-types';
import { PasswordCheckService } from './reauth/password-check.service';
import {
  closePendingOnAdminDelete,
  markRestored,
} from './deletion/deletion-steps';
import { notRestorable } from './deletion/deletion.service';
import { NO_META, type RequestMeta } from './events/request-meta';
import {
  AdminAlertsService,
  type AdminAlert,
} from './admin/admin-alerts.service';
import { AdminStandingService, isAdmin } from './admin/admin-standing.service';
import {
  adminCodeRequired,
  isSuiteAdmin,
  isSuiteAdminNoRolesError,
  notSystemAdmin,
  useStatusRoute,
  suiteAdminNoRoles,
  suiteAdminSelfOnly,
  temporaryRole,
} from './admin/admin-errors';
import {
  PEOPLE_GROUPS,
  afterCursor,
  cursorAfter,
  decodePeopleCursor,
  filterKey,
  groupWhere,
  parsePeopleLimit,
  parseStatuses,
  peopleOrder,
  statusesWhere,
  statusWhere,
  FACET_STATUSES,
  type FacetStatus,
  type PeopleGroup,
  type PeopleSort,
} from './admin/people-page';
import { accessKey, accessWhere, parseAccess } from './admin/people-access';

const DAY_MS = 86_400_000;

/** Who sent a code and from where (spec 0011, AC-5); the user themselves when left out. */
type CodeSender = { actorId?: string; meta?: RequestMeta };
import { PrismaService } from '../shared/prisma.service';
import {
  CatalogService,
  holdsAdmin,
  type AdminRoles,
} from './roles/catalog.service';
import type { RoleAssignment } from './roles/catalog.types';
import { TokenService } from './tokens/token.service';
import { SessionService } from './sessions/session.service';
import { MailService } from '../shared/mail.service';
import { CreateUserDto } from './dto/create-user.dto';
import { ListUsersQueryDto } from './dto/list-users.query.dto';
import { LoginDto } from './dto/login.dto';
import { SetUserStatusDto } from './dto/set-user-status.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { RoleAssignmentDto } from './dto/role-assignment.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { StartEmailChangeDto } from './dto/email-verification.dto';
import { coded } from './errors';
import { DEV_EMAIL_DOMAINS } from '../shared/dev-email-domains';
import {
  accountLocked,
  countWrongPassword,
  lockActive,
  MAX_FAILED_ATTEMPTS,
} from './lockout';
import { CodeService, type CheckResult } from './codes/code.service';
import {
  CodeSendLimitError,
  MailFailedError,
  codeExpired,
  invalidCode,
} from './codes/code-errors';
import {
  adminChangedEmailEmail,
  emailChangeCodeEmail,
  emailChangeStartedEmail,
  emailChangedEmail,
  passwordCodeEmail,
  type Email,
} from './codes/code-emails';
import {
  SELF_DEACTIVATE,
  SELF_DELETE,
  SELF_ROLE,
  adminSystems,
  assertAdminsRemain,
  assertAnotherAdmin,
  change,
  lockAccount,
  parseRolesKey,
  roleChanges,
  otherRolesKey,
  rolesKey,
} from './user-changes';
import type { EventInput } from './events/account-events.service';
import {
  type ReadScope,
  AccountScope,
  AdminCaller,
  LOOKUP_LIMIT,
  SuiteScope,
  assertInReadScope,
  assertInScope,
  LookupLimiter,
  assertInSystem,
  assertNotAdminElsewhere,
  assertAdminsEverySystem,
  assertNotShared,
  assertSuiteMayAct,
  assertOwnSystemRoles,
  otherSystems,
  replaceSystemRoles,
} from './user-scope';
import { offInSystems } from './off-in-system';

export { newOtp } from './codes/code.service';

/** The password family: setup and reset codes (spec 0009, AC-2). */
const PASSWORD_CODES = [
  VerificationPurpose.PASSWORD_SETUP,
  VerificationPurpose.PASSWORD_RESET,
] as const;
const EMAIL_CHANGE = [VerificationPurpose.EMAIL_CHANGE] as const;
/** A temporary password is stored as a PASSWORD_SETUP code (one use, 24 hours). */
const TEMPORARY_PASSWORD = [VerificationPurpose.PASSWORD_SETUP] as const;

/** The password rule every set password route uses (the reset DTO has the same pattern). */
export const STRONG_PASSWORD =
  /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
export const STRONG_PASSWORD_MESSAGE =
  'Password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, one number, and one special character.';

/** AC-17, AC-21: an address another account holds (deleted accounts included). */
const emailTaken = () =>
  coded(
    HttpStatus.CONFLICT,
    'EMAIL_TAKEN',
    'Another account already uses this email',
  );

const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: string }).code === 'P2002';

/**
 * Suite spec 0015: a deactivated account learns so only after its right password (and a code
 * step, when one runs). Anyone without the password still gets the generic 401.
 */
const accountInactive = () =>
  coded(
    HttpStatus.FORBIDDEN,
    'ACCOUNT_INACTIVE',
    'This account is deactivated. Ask your admin to turn it back on.',
  );

// Domains a development machine accepts without a DNS lookup (and logs instead of mailing)
export { DEV_EMAIL_DOMAINS };

export async function validateEmailDomain(
  email: string,
  production: boolean,
): Promise<void> {
  const domain = email.split('@')[1];
  if (!domain) {
    throw new BadRequestException('Invalid email format');
  }

  // Made up test addresses skip the mail check on your own machine only; when hosted, every
  // address must be on a domain that can receive mail, or its setup and reset codes never arrive
  if (!production && DEV_EMAIL_DOMAINS.includes(domain.toLowerCase())) {
    return;
  }

  return new Promise((resolve, reject) => {
    dns.resolveMx(domain, (err, addresses) => {
      if (err || !addresses || addresses.length === 0) {
        dns.resolve(domain, (err2, ips) => {
          if (err2 || !ips || ips.length === 0) {
            reject(
              new BadRequestException(
                'Email domain does not exist or cannot receive mail',
              ),
            );
          } else {
            resolve();
          }
        });
      } else {
        resolve();
      }
    });
  });
}

/** The stable `code` of a coded error body (spec 0001 section 11), if any. */
function errorCode(error: unknown): string | undefined {
  if (!(error instanceof HttpException)) return undefined;
  const body = error.getResponse();
  return typeof body === 'object' && body !== null && 'code' in body
    ? String(body.code)
    : undefined;
}

/** Only the part after `@`, for the no account log line (spec 0011, AC-2). */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at >= 0 ? email.slice(at + 1).toLowerCase() : '';
}
const FORGOT_PASSWORD_MESSAGE =
  'If that email is registered, an OTP has been sent.';

/** The fields every admin answer returns, mapped by mapManagedUser. */
const MANAGED_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  emailVerified: true,
  passwordSet: true,
  contact: true,
  profilePicture: true,
  isActive: true,
  lockedAt: true,
  createdAt: true,
  updatedAt: true,
  roles: {
    select: {
      role: true,
      system: true,
      temporaryGrant: { select: { expiresAt: true } },
    },
  },
} satisfies Prisma.UserSelect;

/** A People list row and the person page: the admin fields plus the two flags (spec 0013). */
/** The filters the People list and its facets share (suite spec 0019, AC-21a, AC-21b). */
export type PeopleFilterQuery = {
  q?: string;
  status?: string;
  access?: string;
};

/** Suite spec 0019, AC-21b: the facets order, VRMS, VMMS, BMS (the filter's row order). */
const FACET_SYSTEM_ORDER: readonly SystemType[] = [
  SystemType.VRMS,
  SystemType.VMMS,
  SystemType.BMS,
];

/** The `GET /auth/admin/users/facets` body (suite spec 0019, AC-21b): counts only. */
export type PeopleFacets = {
  total: number;
  status: Record<FacetStatus, number>;
  systems: {
    system: SystemType;
    count: number;
    roles: { code: string; count: number }[];
  }[];
};

const PERSON_LIST_SELECT = {
  ...MANAGED_USER_SELECT,
  // Suite spec 0018, AC-17: each role also says since when it is held ("Since [date]")
  roles: {
    select: {
      role: true,
      system: true,
      createdAt: true,
      temporaryGrant: { select: { expiresAt: true } },
    },
  },
  lastSignedInAt: true,
  deletedAt: true,
  // Spec 0012, AC-9: an EXISTS on a pending request
  deletionRequests: {
    where: { status: DeletionRequestStatus.PENDING },
    select: { id: true },
    take: 1,
  },
  suiteAdmin: { select: { userId: true } },
} satisfies Prisma.UserSelect;

type PersonListRecord = Prisma.UserGetPayload<{
  select: typeof PERSON_LIST_SELECT;
}>;

/** The signed in caller of a public route, when they sent a valid token (OptionalJwtAuthGuard). */
export type OptionalCaller = {
  sub: string;
  email: string;
  sid: string;
  roles: RoleAssignment[];
  signInCodeAt: Date | null;
} | null;

type ManagedUserRecord = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  passwordSet: boolean;
  contact: string | null;
  profilePicture: string | null;
  isActive: boolean;
  lockedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  roles: (RoleAssignment & {
    temporaryGrant?: { expiresAt: Date } | null;
  })[];
};

/** The person a login finishes for (the launcher answer and the session). */
export type SignInUser = {
  id: string;
  name: string;
  email: string;
  profilePicture: string | null;
};

export type AuthUserResponse = {
  id: string;
  name: string;
  email: string;
  contact: string | null;
  profilePicture: string | null;
  roles: RoleAssignment[];
};

export type ManagedUserResponse = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  /** Spec 0009, AC-22: false while setup is pending. */
  passwordSet: boolean;
  contact: string | null;
  profilePicture: string | null;
  isActive: boolean;
  isLocked: boolean;
  lockedAt: string | null;
  createdAt: string;
  updatedAt: string;
  roles: RoleAssignment[];
};

/**
 * Suite spec 0017, AC-21: a role with when its temporary grant ends, null when permanent. Suite
 * spec 0018, AC-17: and when this person was given it.
 */
export type PersonRole = RoleAssignment & {
  temporaryUntil: string | null;
  createdAt: string;
};

/** An admin answer: only the caller's system roles, plus the other systems by name (spec 0011, AC-26). */
export type ScopedUserResponse = ManagedUserResponse & {
  otherSystems: SystemType[];
  /** Spec 0013, AC-11: the latest end of the returned roles' temporary grants, else null. */
  temporaryUntil: string | null;
};

/** A People list row (spec 0013, AC-23; suite spec 0017, AC-21). */
export type PersonListItem = Omit<ScopedUserResponse, 'roles'> & {
  roles: PersonRole[];
  /** The newest sign in, or null if never (or pruned by event retention). */
  lastSignedInAt: string | null;
  pendingDeletion: boolean;
  /** Set for a deleted account not erased yet (the Deleted filter). */
  deletedAt: string | null;
  suiteAdmin: boolean;
  /**
   * Who does what: the systems (of the read scope) whose admin took this person off that system
   * only; they hold no role there now ("No access to <system>", Reactivate).
   */
  offIn: SystemType[];
};

/** The person page answer (spec 0013, AC-23; suite spec 0017, AC-21). */
export type PersonResponse = PersonListItem & {
  deletedAt: string | null;
  /** Who made the account; null when it was the person, nobody known, or the creator is erased. */
  addedBy: { id: string; name: string } | null;
  /** SIGN_IN_FAILED and LOCKED_OUT events in the last 30 days, every system. */
  failedSignIns30d: number;
  /** Live sessions, by the sessions list's rule. */
  sessionCount: number;
  /** The newest unused setup code's expiry, even when past; null when there is none. */
  setupCodeExpiresAt: string | null;
  /** `deletedAt` plus ACCOUNT_ERASURE_GRACE_DAYS; null when not deleted. */
  restorableUntil: string | null;
};

export type LookupUserResponse = {
  id: string;
  name: string;
  email: string;
  systems: SystemType[];
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly lookupLimiter = new LookupLimiter();
  /** The portal host setup and reset emails name in plain text (suite spec 0009, AC-34). */
  private readonly portalHost: string;
  /** Hosted: every email domain must receive mail (`validateEmailDomain`). */
  private readonly production: boolean;
  private readonly graceDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly mailService: MailService,
    config: ConfigService<Env, true>,
    private readonly sessions: SessionService,
    private readonly catalog: CatalogService,
    private readonly codes: CodeService,
    private readonly events: AccountEventsService,
    private readonly passwords: PasswordCheckService,
    private readonly admins: AdminStandingService,
    private readonly alerts: AdminAlertsService,
  ) {
    // PORTAL_URL is required and checked at boot (spec 0010)
    this.portalHost = portalHostOf(config.get('PORTAL_URL', { infer: true }));
    this.production = config.get('NODE_ENV', { infer: true }) === 'production';
    this.graceDays = config.get('ACCOUNT_ERASURE_GRACE_DAYS', { infer: true });
  }

  /**
   * The password check shared by the portal and the mobile login: lockout, inactive accounts,
   * the failure counter. Which systems the person may enter is decided by the caller (the
   * launcher answer, spec 0007; the mobile grant, spec 0004).
   */
  async checkCredentials(
    dto: Pick<LoginDto, 'email' | 'password'>,
    meta: RequestMeta,
  ): Promise<{
    user: SignInUser & { emailVerified: boolean };
    /** The password was the live temporary password: no session until they set their own. */
    setPasswordRequired?: boolean;
  }> {
    // TODO: Transparent migration — if passwordHash starts with '$2b$' (bcrypt),
    // verify with bcrypt first, re-hash with argon2, then save. Requires bcrypt as
    // an optional dep. Skipped until all passwords are migrated.

    const user = await this.prisma.user.findFirst({
      // Stored addresses are lowercase, so a typed capital letter still finds the account
      where: { email: dto.email.trim().toLowerCase(), deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        contact: true,
        profilePicture: true,
        emailVerified: true,
        passwordHash: true,
        isActive: true,
        failedLoginAttempts: true,
        lockedAt: true,
        roles: {
          select: {
            role: true,
            system: true,
          },
        },
      },
    });

    // User not found — generic message to prevent user enumeration. Spec 0011, AC-2: no row,
    // one log line with the address and only the email's domain
    if (!user) {
      this.logger.warn(
        `sign in for no account ip=${meta.ip ?? '-'} domain=@${emailDomain(dto.email)}`,
      );
      throw new UnauthorizedException('Invalid credentials');
    }

    // A running lock is checked before the password, so a locked account tries nothing
    if (lockActive(user.lockedAt)) {
      await this.recordFail(user.id, SignInFailReason.ACCOUNT_LOCKED, meta);
      throw accountLocked(user.lockedAt);
    }

    const isPasswordValid = await argon2.verify(
      user.passwordHash,
      dto.password,
    );
    // A live temporary password also lets them in, only as far as "Set your password"
    const temporary =
      !isPasswordValid &&
      (await this.matchesTemporaryPassword(user.id, dto.password, meta));

    if (!isPasswordValid && !temporary) {
      // The row (and the counter) commit before the error answer (AC-7)
      const outcome = await this.recordFail(
        user.id,
        SignInFailReason.WRONG_PASSWORD,
        meta,
      );
      if (outcome.locked) {
        throw accountLocked();
      }

      throw new UnauthorizedException({
        message: 'Invalid credentials',
        remainingAttempts: outcome.attemptsLeft,
        isLocked: false,
      });
    }

    // Spec 0015: the right password on a deactivated account says so (the count is left alone)
    if (!user.isActive) {
      await this.recordFail(user.id, SignInFailReason.ACCOUNT_INACTIVE, meta);
      throw accountInactive();
    }

    // Successful login: reset the counter, and clear a lock that ran out
    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginAttempts: 0, lockedAt: null },
    });

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        profilePicture: user.profilePicture,
        emailVerified: user.emailVerified,
      },
      ...(temporary ? { setPasswordRequired: true } : {}),
    };
  }

  /**
   * True when `password` is the person's live temporary password (a PASSWORD_SETUP code). Not
   * used up here: only `setFirstPassword` uses it. A wrong guess counts as a code try too.
   */
  private async matchesTemporaryPassword(
    userId: string,
    password: string,
    meta: RequestMeta,
  ): Promise<boolean> {
    const live = await this.codes.liveCode(userId, TEMPORARY_PASSWORD);
    if (!live) return false;
    const result = await this.codes.check({
      target: { userId, purposes: TEMPORARY_PASSWORD },
      code: password,
      consume: false,
      meta,
    });
    return result.kind === 'right';
  }

  /**
   * The first sign in with a temporary password: it is used up, the new password is saved (the
   * email counts as confirmed, a lock ends), and the caller then signs in as a normal login does.
   * 400 `WRONG_CODE` with `attemptsLeft`, 400 `CODE_EXPIRED` (used, expired or retired),
   * 400 `WEAK_PASSWORD`, 403 `ACCOUNT_INACTIVE`. An unknown email answers `CODE_EXPIRED` too.
   */
  async setFirstPassword(
    input: { email: string; temporaryPassword: string; newPassword: string },
    meta: RequestMeta,
  ): Promise<SignInUser & { emailVerified: boolean }> {
    if (!STRONG_PASSWORD.test(input.newPassword)) {
      throw coded(
        HttpStatus.BAD_REQUEST,
        'WEAK_PASSWORD',
        STRONG_PASSWORD_MESSAGE,
      );
    }
    const user = await this.prisma.user.findFirst({
      where: {
        email: { equals: input.email.trim(), mode: 'insensitive' },
        deletedAt: null,
      },
      select: { id: true, isActive: true },
    });
    const expired = () =>
      coded(
        HttpStatus.BAD_REQUEST,
        'CODE_EXPIRED',
        'This temporary password expired or was already used. Ask your admin for a new one.',
      );
    if (!user) throw expired();

    const passwordHash = await argon2.hash(input.newPassword);
    const result = await this.codes.check({
      target: { userId: user.id, purposes: TEMPORARY_PASSWORD },
      code: input.temporaryPassword,
      consume: user.isActive,
      meta,
      onRight: async (tx) => {
        // A deactivated account keeps its old password and the code
        if (!user.isActive) return;
        await tx.user.update({
          where: { id: user.id },
          data: {
            passwordHash,
            emailVerified: true,
            passwordSet: true,
            lockedAt: null,
            failedLoginAttempts: 0,
          },
        });
        await this.events.record(tx, {
          userId: user.id,
          actorId: user.id,
          type: AccountEventType.PASSWORD_CHANGED,
          meta,
        });
        // Any session from before (a reset of a signed in person) ends with the old password
        await this.sessions.endAllForUser(
          tx,
          user.id,
          SessionEndReason.PASSWORD_CHANGED,
          { ip: meta.ip },
        );
      },
    });
    if (result.kind === 'wrong') {
      // `attemptsLeft` at the top, as WRONG_PASSWORD answers it (the mob contract)
      throw new BadRequestException({
        statusCode: HttpStatus.BAD_REQUEST,
        message: 'That temporary password is not right',
        error: 'Bad Request',
        code: 'WRONG_CODE',
        attemptsLeft: result.attemptsLeft,
      });
    }
    if (result.kind !== 'right') throw expired();
    // Spec 0015: only someone with the right password hears that the account is deactivated
    if (!user.isActive) throw accountInactive();
    const signedIn = await this.assertCanSignIn(user.id, meta);
    return { ...signedIn, emailVerified: true };
  }

  /**
   * Spec 0009, AC-9 step (2): the account checks `/auth/login` makes, without a password and
   * without counting anything. Locked: 403 `ACCOUNT_LOCKED`; deactivated or deleted: 401.
   */
  async assertCanSignIn(
    userId: string,
    meta: RequestMeta,
  ): Promise<SignInUser> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        profilePicture: true,
        isActive: true,
        lockedAt: true,
      },
    });
    // A deleted account counts as no account: no row (spec 0011, AC-1)
    if (!user) throw new UnauthorizedException('Invalid credentials');
    if (lockActive(user.lockedAt)) {
      await this.recordFail(user.id, SignInFailReason.ACCOUNT_LOCKED, meta);
      throw accountLocked(user.lockedAt);
    }
    // The password was right before this step started, so the account may hear why
    if (!user.isActive) {
      await this.recordFail(user.id, SignInFailReason.ACCOUNT_INACTIVE, meta);
      throw accountInactive();
    }
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      profilePicture: user.profilePicture,
    };
  }

  /**
   * Spec 0011, AC-1, AC-1b, AC-7: the one place a refused sign in is recorded, called from every
   * place that refuses one. Its row commits on its own (callers throw afterwards). A wrong
   * password moves the counter in one atomic UPDATE in the same transaction as the row: the 5th
   * writes one `LOCKED_OUT` and no `SIGN_IN_FAILED`, and a parallel try that finds the account
   * already locked writes `ACCOUNT_LOCKED`. The actor is left null: a refused try is not proof
   * that the person made it.
   */
  async recordFail(
    userId: string,
    reason: SignInFailReason,
    meta: RequestMeta,
    extra: { system?: SystemType; clientId?: string } = {},
  ): Promise<{ locked: boolean; attemptsLeft: number }> {
    const fail = (
      tx: Prisma.TransactionClient,
      failReason: SignInFailReason,
      attemptsLeft: number | null = null,
    ) =>
      this.events.record(tx, {
        userId,
        type: AccountEventType.SIGN_IN_FAILED,
        reason: failReason,
        attemptsLeft,
        system: extra.system ?? null,
        clientId: extra.clientId ?? null,
        meta,
      });

    if (reason !== SignInFailReason.WRONG_PASSWORD) {
      await this.prisma.$transaction((tx) => fail(tx, reason));
      return {
        locked: reason === SignInFailReason.ACCOUNT_LOCKED,
        attemptsLeft: 0,
      };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ attempts: number; locked: boolean }[]>(
        countWrongPassword(userId),
      );
      if (!row) {
        // Locked by a parallel try between the read and this update
        await fail(tx, SignInFailReason.ACCOUNT_LOCKED);
        return { locked: true, attemptsLeft: 0 };
      }
      if (row.locked) {
        await this.events.record(tx, {
          userId,
          type: AccountEventType.LOCKED_OUT,
          clientId: extra.clientId ?? null,
          meta,
        });
        return { locked: true, attemptsLeft: 0, lockedNow: true };
      }
      const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - row.attempts);
      await fail(tx, reason, attemptsLeft);
      return { locked: false, attemptsLeft };
    });
    // The admin model: the person's system admins hear about a lockout (no actor: automatic)
    if ('lockedNow' in result) {
      await this.alerts.send(null, [{ kind: 'LOCKED_OUT', targetId: userId }]);
    }
    return { locked: result.locked, attemptsLeft: result.attemptsLeft };
  }

  /**
   * Runs a sign in's system check (the launcher answer, the mobile grant) and records a
   * `NO_SYSTEM_ACCESS` or `APP_NOT_ALLOWED` refusal through `recordFail` before it is rethrown.
   * `APP_NOT_ALLOWED` carries the app's system; `NO_SYSTEM_ACCESS` stays account wide.
   */
  async withSignInCheck<T>(
    userId: string,
    meta: RequestMeta,
    check: () => Promise<T>,
    app: { system?: SystemType; clientId?: string } = {},
  ): Promise<T> {
    try {
      return await check();
    } catch (error) {
      const code = errorCode(error);
      if (code === SignInFailReason.NO_SYSTEM_ACCESS) {
        await this.recordFail(userId, code, meta, { clientId: app.clientId });
      } else if (code === SignInFailReason.APP_NOT_ALLOWED) {
        await this.recordFail(userId, code, meta, app);
      }
      throw error;
    }
  }

  /**
   * Spec 0013, AC-14a, AC-14b: uses the actor's `ADMIN_ACTION` reauth token inside `tx` (a
   * rollback leaves it unused), or 403 `REAUTH_REQUIRED`.
   */
  private useAdminAction(
    tx: Prisma.TransactionClient,
    actor: { id: string; sid: string },
    reauthToken: unknown,
  ): Promise<void> {
    return this.passwords.consumeReauthToken(
      tx,
      typeof reauthToken === 'string' ? reauthToken : undefined,
      actor.id,
      actor.sid,
      ReauthPurpose.ADMIN_ACTION,
    );
  }

  /** AC-13: one alert per system whose admin role `before` and `after` differ on. */
  private async adminRoleAlerts(
    userId: string,
    before: RoleAssignment[],
    after: RoleAssignment[],
    db: Prisma.TransactionClient,
  ): Promise<AdminAlert[]> {
    const admins = await this.catalog.adminRoles(db);
    const was = new Set(adminSystems(before, admins));
    const now = new Set(adminSystems(after, admins));
    const alerts: AdminAlert[] = [];
    for (const system of now) {
      if (!was.has(system)) {
        alerts.push({
          kind: 'ADMIN_ROLE_ADDED',
          targetId: userId,
          systems: [system],
          roleSystem: system,
        });
      }
    }
    for (const system of was) {
      if (!now.has(system)) {
        alerts.push({
          kind: 'ADMIN_ROLE_REMOVED',
          targetId: userId,
          systems: [system],
          roleSystem: system,
        });
      }
    }
    return alerts;
  }

  /**
   * Spec 0013, AC-13, AC-14c: the alerts for roles given on create, attach or edit. An admin
   * role is `ADMIN_ROLE_ADDED` for anyone; when a suite admin acts, every other role given is
   * `SUITE_ROLE_GIVEN` and a new account is `SUITE_ACCOUNT_CREATED`; when a system admin acts,
   * a new account is `ACCOUNT_CREATED` and an existing one given access is `ACCESS_GIVEN`.
   */
  private grantAlerts(
    userId: string,
    actor: AdminCaller,
    added: RoleAssignment[],
    admins: AdminRoles,
    created: boolean,
    attached = false,
  ): AdminAlert[] {
    const alerts: AdminAlert[] = [];
    if (created || (attached && !actor.suite)) {
      alerts.push({
        kind: actor.suite
          ? 'SUITE_ACCOUNT_CREATED'
          : created
            ? 'ACCOUNT_CREATED'
            : 'ACCESS_GIVEN',
        targetId: userId,
        systems: [actor.system],
        roleSystem: actor.system,
      });
    }
    for (const role of added) {
      if (admins.get(role.system) === role.role) {
        alerts.push({
          kind: 'ADMIN_ROLE_ADDED',
          targetId: userId,
          systems: [role.system],
          roleSystem: role.system,
        });
      } else if (actor.suite) {
        alerts.push({
          kind: 'SUITE_ROLE_GIVEN',
          targetId: userId,
          systems: [role.system],
          roleSystem: role.system,
          role: role.role,
        });
      }
    }
    return alerts;
  }

  /**
   * Suite spec 0018, child 0001 AC-14 and AC-17: Add people. Moves every listed person into
   * `role`, replacing their roles in `actor.system` as Change role does, all or nothing. Locks the
   * role row first (a Delete can't race it), then each account in id order, then judges
   * `LAST_ADMIN` on the end state of the whole batch. The password step applies only when `role`
   * is the system's admin role. People who already hold it are skipped.
   */
  async moveToRole(
    role: string,
    userIds: string[],
    reauthToken: string | undefined,
    actor: AdminCaller,
  ): Promise<{ moved: number; skipped: number }> {
    // Who does what: roles are given by the system's own admin
    if (actor.suite) throw notSystemAdmin();
    const system = actor.system;
    const ids = [...new Set(userIds.map((id) => id.toLowerCase()))].sort();
    if (ids.includes(actor.id)) {
      throw coded(HttpStatus.CONFLICT, 'SELF_ROLE', SELF_ROLE);
    }

    const { moved, skipped, alerts } = await this.prisma.$transaction(
      async (tx) => {
        const target = await tx.$queryRaw<
          { is_system_admin: boolean; deleted_at: Date | null }[]
        >`SELECT "is_system_admin", "deleted_at" FROM "system_roles"
           WHERE "system" = ${system}::"SystemType" AND "code" = ${role}
           FOR UPDATE`;
        if (!target[0] || target[0].deleted_at !== null) {
          throw coded(
            HttpStatus.BAD_REQUEST,
            'UNKNOWN_ROLE',
            `${system} has no role ${role}`,
          );
        }
        const givesAdmin = target[0].is_system_admin;

        for (const id of ids) await lockAccount(tx, id);
        const people = await tx.user.findMany({
          where: { id: { in: ids }, deletedAt: null },
          select: {
            id: true,
            name: true,
            isActive: true,
            roles: {
              select: { role: true, system: true, temporaryGrantId: true },
            },
          },
        });
        const byId = new Map(people.map((p) => [p.id, p]));
        const admins = await this.catalog.adminRoles(tx);

        const moves: {
          id: string;
          before: RoleAssignment[];
          after: RoleAssignment[];
        }[] = [];
        const leavingAdmin: { id: string; name: string }[] = [];
        let skippedCount = 0;
        for (const id of ids) {
          const person = byId.get(id);
          const own = person?.roles.filter((r) => r.system === system) ?? [];
          if (!person || own.length === 0) {
            throw coded(
              HttpStatus.BAD_REQUEST,
              'NOT_IN_SYSTEM',
              `${person?.name ?? 'This person'} has no role in ${system}`,
            );
          }
          if (own.some((r) => r.role === role)) {
            skippedCount += 1;
            continue;
          }
          if (own.some((r) => !!r.temporaryGrantId)) {
            throw coded(
              HttpStatus.CONFLICT,
              'TEMPORARY_ROLE',
              `${person.name}'s role is temporary and ends by itself.`,
            );
          }
          if ((await this.admins.standing(id, tx)).suiteAdmin) {
            throw suiteAdminNoRoles();
          }
          const before = person.roles.map((r) => ({
            role: r.role,
            system: r.system,
          }));
          const after = replaceSystemRoles(before, [{ role, system }], system);
          await this.catalog.assertWithinLimit(after, system, tx);
          if (
            person.isActive &&
            !givesAdmin &&
            own.some((r) => admins.get(system) === r.role)
          ) {
            leavingAdmin.push({ id, name: person.name });
          }
          moves.push({ id, before, after });
        }

        await assertAdminsRemain(tx, leavingAdmin, system);
        if (givesAdmin && moves.length > 0) {
          await this.useAdminAction(tx, actor, reauthToken);
        }

        const roleAlerts: AdminAlert[] = [];
        const events: EventInput[] = [];
        for (const move of moves) {
          // Only this system's rows change; temporary rows were refused above
          await tx.userRoleAssignment.deleteMany({
            where: { userId: move.id, system, role: { not: role } },
          });
          await tx.userRoleAssignment.create({
            data: { userId: move.id, system, role },
          });
          events.push(...roleChanges(move.id, actor, move.before, move.after));
          const adminLines = await this.adminRoleAlerts(
            move.id,
            move.before,
            move.after,
            tx,
          );
          roleAlerts.push(...adminLines);
          // An admin role line already says what changed in this system
          if (
            adminLines.length === 0 &&
            otherRolesKey(move.before, system, admins) !==
              otherRolesKey(move.after, system, admins)
          ) {
            roleAlerts.push({
              kind: 'ROLES_CHANGED',
              targetId: move.id,
              systems: [system],
              roleSystem: system,
            });
          }
        }
        await this.events.recordMany(tx, events);
        return {
          moved: moves.length,
          skipped: skippedCount,
          alerts: roleAlerts,
        };
      },
    );

    await this.alerts.send(actor.id, alerts);
    return { moved, skipped };
  }

  async unlockUser(
    userId: string,
    actor: AdminCaller,
    reauthToken?: unknown,
  ): Promise<ScopedUserResponse> {
    const { user, alerts } = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: {
          lockedAt: true,
          roles: { select: { role: true, system: true } },
        },
      });
      assertInSystem(existing, actor.system);
      const target = await this.admins.standing(userId, tx);
      assertSuiteMayAct(actor, target);
      // Not locked (or the lock ran out): nothing changes, so no change row, no recheck and no alert
      if (!lockActive(existing.lockedAt)) {
        return {
          user: await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: MANAGED_USER_SELECT,
          }),
          alerts: [] as AdminAlert[],
        };
      }
      // Spec 0013, AC-14b: unlocking an admin account needs the actor's password again
      if (isAdmin(target)) await this.useAdminAction(tx, actor, reauthToken);
      const updated = await tx.user.update({
        where: { id: userId },
        data: { lockedAt: null, failedLoginAttempts: 0 },
        select: MANAGED_USER_SELECT,
      });
      await this.events.record(
        tx,
        change(userId, actor, AccountEventType.UNLOCKED),
      );
      const unlockAlerts: AdminAlert[] = [
        { kind: 'ADMIN_UNLOCKED', targetId: userId },
      ];
      return { user: updated, alerts: unlockAlerts };
    });

    await this.alerts.send(actor.id, alerts);
    return this.mapScopedUser(user, actor.system);
  }

  /**
   * Spec 0013, AC-16: an admin sends a reset code (a setup code while setup is pending) to a
   * person of their system, by id. 409 `NOT_ACTIVE` for an inactive account; the code limits
   * answer 429 `CODE_SEND_LIMIT` and a failed email 503 `MAIL_FAILED`. An admin account needs
   * the actor's recheck and alerts (AC-14b).
   */
  async sendPasswordCode(
    userId: string,
    actor: AdminCaller,
    reauthToken?: unknown,
  ): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        isActive: true,
        passwordSet: true,
        roles: { select: { role: true, system: true } },
      },
    });
    assertInSystem(user, actor.system);
    const target = await this.admins.standing(userId);
    assertSuiteMayAct(actor, target);
    if (!user.isActive) {
      throw coded(
        HttpStatus.CONFLICT,
        'NOT_ACTIVE',
        'Activate this account before sending it a code',
      );
    }
    if (isAdmin(target)) {
      await this.prisma.$transaction((tx) =>
        this.useAdminAction(tx, actor, reauthToken),
      );
    }
    // An admin's "Send new one": always a new temporary password (one use, 24 hours)
    const purpose = VerificationPurpose.PASSWORD_SETUP;
    const result = await this.issuePasswordCode(user, purpose, {
      actorId: actor.id,
      meta: actor.meta,
    });
    if (result.kind === 'limited') {
      throw new CodeSendLimitError(result.retryAfter);
    }
    await this.alerts.send(actor.id, [
      { kind: 'ADMIN_CODE_SENT', targetId: userId },
    ]);
  }

  /**
   * Only users who hold a role in the caller's system. A `system` query can't widen it: the
   * guard already refused a `?system=` that differs from the token's `aud`. A `role` filter is
   * checked against that system's catalog (spec 0004, AC-9).
   */
  async listUsers(
    query: ListUsersQueryDto,
    caller: Pick<AdminCaller, 'system'>,
  ): Promise<(ScopedUserResponse & { pendingDeletion: boolean })[]> {
    if (query.role !== undefined) {
      await this.catalog.assertKnownRole(caller.system, query.role);
    }
    const users = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        roles: {
          some: {
            system: caller.system,
            ...(query.role !== undefined ? { role: query.role } : {}),
          },
        },
      },
      select: {
        ...MANAGED_USER_SELECT,
        // Spec 0012, AC-9: an EXISTS on a pending request
        deletionRequests: {
          where: { status: DeletionRequestStatus.PENDING },
          select: { id: true },
          take: 1,
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return users.map(({ deletionRequests, ...user }) => ({
      ...this.mapScopedUser(user, caller.system),
      pendingDeletion: deletionRequests.length > 0,
    }));
  }

  /**
   * Spec 0013, AC-16, AC-23: the portal's People list, people holding a role in the scope's
   * systems (everyone for a suite admin), not deleted, searched by name, email or a role's
   * display name, filtered by status. Suite spec 0017, AC-5, AC-20: one `group` at a time with
   * every group's `counts`, three sorts, keyset cursors bound to the sort and the filters.
   */
  async listPeople(
    query: PeopleFilterQuery & {
      group?: PeopleGroup;
      sort?: PeopleSort;
      role?: string;
      excludeRole?: string;
      assignable?: 'true' | 'false';
      cursor?: string;
      limit?: string;
    },
    scope: ReadScope,
    callerId?: string,
  ): Promise<{
    items: PersonListItem[];
    next: string | null;
    counts?: Record<PeopleGroup, number>;
  }> {
    if (query.role !== undefined) {
      if (scope.only === null) {
        throw coded(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_FAILED',
          'A role filter needs a system',
        );
      }
      // Suite spec 0019, AC-21a: `role` stays for old callers; never both
      if (query.access !== undefined) {
        throw coded(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_FAILED',
          'Send access or role, not both',
        );
      }
      await this.catalog.assertKnownRole(scope.only, query.role);
    }
    // Suite spec 0018, AC-14: Add people's candidates
    if (query.excludeRole !== undefined) {
      if (scope.only === null) {
        throw coded(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_FAILED',
          'excludeRole needs a system',
        );
      }
      await this.catalog.assertKnownRole(scope.only, query.excludeRole);
    }
    const assignable = query.assignable === 'true';
    const sort = query.sort ?? 'name';
    const limit = parsePeopleLimit(query.limit);
    const filter = await this.peopleFilter(query, scope);
    const filters = filterKey([
      scope.only ?? scope.systems?.join(',') ?? '*',
      filter.q,
      query.group,
      filter.statuses.join(','),
      query.role,
      query.excludeRole,
      assignable ? 'assignable' : undefined,
      // Added last so cursors made before `access` existed keep their fingerprint
      ...(filter.access.length > 0 ? [accessKey(filter.access)] : []),
    ]);
    const cursor = query.cursor
      ? decodePeopleCursor(query.cursor, { sort, filters })
      : null;
    const base: Prisma.UserWhereInput[] = [
      ...filter.people(query.role),
      statusesWhere(filter.statuses),
      accessWhere(filter.access),
      // Suite spec 0018, AC-14: Add people's candidates
      query.excludeRole !== undefined && scope.only !== null
        ? {
            NOT: {
              roles: { some: { system: scope.only, role: query.excludeRole } },
            },
          }
        : {},
      assignable
        ? {
            suiteAdmin: null,
            ...(callerId ? { id: { not: callerId } } : {}),
          }
        : {},
    ];
    const [rows, counts] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          AND: [
            ...base,
            query.group ? groupWhere(query.group) : {},
            afterCursor(cursor),
          ],
        },
        select: PERSON_LIST_SELECT,
        orderBy: peopleOrder(sort),
        take: limit + 1,
      }),
      query.group ? this.groupCounts(base) : undefined,
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) =>
        this.mapListItem(row, scope.only, filter.off.get(row.id)),
      ),
      next:
        rows.length > limit && last ? cursorAfter(sort, filters, last) : null,
      ...(counts ? { counts } : {}),
    };
  }

  /**
   * Suite spec 0019, AC-21b: the People filter's counts, distinct people only, never names. Each
   * facet counts under every filter but its own (status counts ignore `status`, system and role
   * counts ignore `access`), on the list's own rules (`statusWhere`, `groupWhere`, `searchWhere`,
   * the read scope), run as parallel counts so no rule is ever copied into SQL.
   */
  async facetPeople(
    query: PeopleFilterQuery,
    scope: ReadScope,
  ): Promise<PeopleFacets> {
    const filter = await this.peopleFilter(query, scope);
    const people = filter.people();
    const byStatus = statusesWhere(filter.statuses);
    const byAccess = accessWhere(filter.access);
    const count = (where: Prisma.UserWhereInput[]) =>
      this.prisma.user.count({ where: { AND: where } });
    const inScope = filter.catalog.filter((s) =>
      scope.only !== null
        ? s.code === scope.only
        : scope.systems === null || scope.systems.includes(s.code),
    );
    const systems = FACET_SYSTEM_ORDER.flatMap(
      (code) => inScope.find((s) => s.code === code) ?? [],
    );
    const [total, statusCounts, systemCounts, roleRows] = await Promise.all([
      count([...people, byStatus, byAccess]),
      Promise.all(
        FACET_STATUSES.map((status) =>
          count([...people, byAccess, statusWhere(status)]),
        ),
      ),
      Promise.all(
        systems.map((s) =>
          count([...people, byStatus, { roles: { some: { system: s.code } } }]),
        ),
      ),
      this.roleFacetRows(
        systems.map((s) => s.code),
        [...people, byStatus],
      ),
    ]);
    const roleCount = new Map(
      roleRows.map((r) => [`${r.system}:${r.role}`, r.count] as const),
    );
    return {
      total,
      status: Object.fromEntries(
        FACET_STATUSES.map((status, i) => [status, statusCounts[i]]),
      ) as Record<FacetStatus, number>,
      systems: systems.map((s, i) => ({
        system: s.code,
        count: systemCounts[i],
        roles: s.roles.map((r) => ({
          code: r.code,
          count: roleCount.get(`${s.code}:${r.code}`) ?? 0,
        })),
      })),
    };
  }

  /**
   * AC-21b: people per role of the given systems, under `people`. `user_roles` holds one row per
   * person, role and system (its unique index), so a row count is a count of distinct people.
   */
  private async roleFacetRows(
    systems: SystemType[],
    people: Prisma.UserWhereInput[],
  ): Promise<{ system: SystemType; role: string; count: number }[]> {
    if (systems.length === 0) return [];
    const rows = await this.prisma.userRoleAssignment.groupBy({
      by: ['system', 'role'],
      where: { system: { in: systems }, user: { AND: people } },
      _count: { _all: true },
    });
    return rows.map((r) => ({
      system: r.system,
      role: r.role,
      count: r._count._all,
    }));
  }

  /**
   * The People filters the list and the facets share: the scope (not deleted; holding a role in
   * the scope's systems, everyone for a suite admin), the search, the statuses and `access`.
   */
  private async peopleFilter(query: PeopleFilterQuery, scope: ReadScope) {
    const catalog = await this.catalog.systems();
    const statuses = parseStatuses(query.status);
    const access = parseAccess(query.access, catalog, scope);
    const q = query.q?.trim() || undefined;
    const systems = scope.systems;
    const search = q ? await this.searchWhere(q, systems) : {};
    // Who does what: people a system admin took off their system stay in their People
    const off =
      systems === null
        ? new Map<string, SystemType[]>()
        : await offInSystems(this.prisma, scope.only ? [scope.only] : systems);
    const offIds = [...off.keys()];
    // Deleted, not erased, people are in scope; the status filter (`live` unless Deleted is
    // picked) keeps them out of every other view
    const people = (role?: string): Prisma.UserWhereInput[] => {
      const holders: Prisma.UserWhereInput = {
        roles: {
          some: {
            system: scope.only ?? { in: systems ?? [] },
            ...(role !== undefined ? { role } : {}),
          },
        },
      };
      return [
        { erasedAt: null },
        // Spec 0013, AC-17: suite scope is every person, people with no role included
        systems === null
          ? {}
          : role === undefined && offIds.length > 0
            ? { OR: [holders, { id: { in: offIds } }] }
            : holders,
        search,
      ];
    };
    return { catalog, statuses, access, q, people, off };
  }

  /** AC-3, AC-20: name, email, or a role whose display name matches, in the systems in scope. */
  private async searchWhere(
    q: string,
    systems: SystemType[] | null,
  ): Promise<Prisma.UserWhereInput> {
    const needle = q.toLowerCase();
    const catalog = await this.catalog.systems();
    const byRole: Prisma.UserWhereInput[] = catalog
      .filter((s) => systems === null || systems.includes(s.code))
      .map((s) => ({
        system: s.code,
        codes: s.roles
          .filter((r) => r.name.toLowerCase().includes(needle))
          .map((r) => r.code),
      }))
      .filter((s) => s.codes.length > 0)
      .map((s) => ({
        roles: { some: { system: s.system, role: { in: s.codes } } },
      }));
    return {
      OR: [
        { name: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        ...byRole,
      ],
    };
  }

  /** AC-5, AC-20: each group's count under the same filters (no cursor). */
  private async groupCounts(
    base: Prisma.UserWhereInput[],
  ): Promise<Record<PeopleGroup, number>> {
    const [attention, active, inactive] = await Promise.all(
      PEOPLE_GROUPS.map((group) =>
        this.prisma.user.count({
          where: { AND: [...base, groupWhere(group)] },
        }),
      ),
    );
    return { attention, active, inactive };
  }

  private mapListItem(
    row: PersonListRecord,
    only: SystemType | null,
    offIn: SystemType[] = [],
  ): PersonListItem {
    const { deletionRequests, suiteAdmin, lastSignedInAt, ...user } = row;
    return {
      ...this.mapScopedUser(user, only),
      // Suite spec 0017, AC-21: each role says when its temporary grant ends
      roles: user.roles
        .filter((r) => only === null || r.system === only)
        .map((r) => ({
          role: r.role,
          system: r.system,
          temporaryUntil: r.temporaryGrant?.expiresAt.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
      lastSignedInAt: lastSignedInAt?.toISOString() ?? null,
      pendingDeletion: deletionRequests.length > 0,
      deletedAt: row.deletedAt?.toISOString() ?? null,
      suiteAdmin: suiteAdmin !== null,
      offIn,
    };
  }

  /**
   * Spec 0013, AC-23: one person for the portal's person page. A soft deleted account in its
   * grace period is shown to a suite admin, and to an admin who named its system (as before), so
   * the page offers Restore; an erased one answers 404 like anyone outside the scope. Suite spec
   * 0017, AC-19, AC-21: with no system, every role of the person; plus the person page facts.
   */
  async getPerson(userId: string, scope: ReadScope): Promise<PersonResponse> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, erasedAt: null },
      select: PERSON_LIST_SELECT,
    });
    const offIn =
      (
        await offInSystems(
          this.prisma,
          scope.only
            ? [scope.only]
            : (scope.systems ?? Object.values(SystemType)),
          [userId],
        )
      ).get(userId) ?? [];
    // Who does what: a person taken off this system stays readable by its admin
    if (!user || offIn.length === 0 || user.deletedAt) {
      assertInReadScope(user, scope);
    }
    const now = new Date();
    const [created, failedSignIns30d, sessionCount, setupCode] =
      await Promise.all([
        this.prisma.accountEvent.findFirst({
          where: { userId, type: AccountEventType.CREATED },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            actor: { select: { id: true, name: true, erasedAt: true } },
          },
        }),
        this.prisma.accountEvent.count({
          where: {
            userId,
            type: {
              in: [
                AccountEventType.SIGN_IN_FAILED,
                AccountEventType.LOCKED_OUT,
              ],
            },
            createdAt: { gte: new Date(now.getTime() - 30 * DAY_MS) },
          },
        }),
        this.sessions.countLive(userId, now),
        this.prisma.verificationCode.findFirst({
          where: {
            userId,
            purpose: VerificationPurpose.PASSWORD_SETUP,
            usedAt: null,
          },
          orderBy: { createdAt: 'desc' },
          select: { expiresAt: true },
        }),
      ]);
    const actor = created?.actor;
    return {
      ...this.mapListItem(user, scope.only, offIn),
      addedBy:
        actor && actor.id !== userId && actor.erasedAt === null
          ? { id: actor.id, name: actor.name }
          : null,
      failedSignIns30d,
      sessionCount,
      setupCodeExpiresAt: setupCode ? setupCode.expiresAt.toISOString() : null,
      restorableUntil: user.deletedAt
        ? new Date(
            user.deletedAt.getTime() + this.graceDays * DAY_MS,
          ).toISOString()
        : null,
    };
  }

  /** Spec 0011, AC-29: active accounts outside the caller's system, to attach a role to. */
  async lookupUsers(
    q: string,
    caller: AdminCaller,
  ): Promise<LookupUserResponse[]> {
    this.lookupLimiter.hit(caller.id);
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        roles: { none: { system: caller.system } },
        // Spec 0013, AC-3: a suite admin can't be given a system role
        suiteAdmin: { is: null },
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
        roles: { select: { system: true } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: LOOKUP_LIMIT,
    });

    return users.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      systems: otherSystems(user.roles, caller.system),
    }));
  }

  async createUser(
    /** `contact` comes only from the portal route (suite spec 0019, AC-22). */
    dto: CreateUserDto & { contact?: string },
    actor: AdminCaller,
  ): Promise<ScopedUserResponse & { setupEmailSent: boolean }> {
    // Who does what: adding a person, or giving an account access, is the system admin's job
    if (actor.suite) throw notSystemAdmin();
    const roleAssignments = this.normalizeRoleAssignments(dto.roleAssignments);
    assertOwnSystemRoles(roleAssignments, actor.system);
    // Spec 0004, AC-10: 400, 403, then UNKNOWN_ROLE, then ROLE_LIMIT
    await this.catalog.assertRoleRules(roleAssignments, actor.system);
    // Spec 0013, AC-14a: giving the admin role needs the actor's password again
    const admins = await this.catalog.adminRoles();
    const givesAdmin = holdsAdmin(roleAssignments, actor.system, admins);
    const recheck = givesAdmin;

    // Spec 0011, AC-30: an email that already has an account outside this system can be attached
    const existing = await this.prisma.user.findFirst({
      where: {
        email: { equals: dto.email.trim(), mode: 'insensitive' },
      },
      select: {
        id: true,
        name: true,
        isActive: true,
        deletedAt: true,
        roles: { select: { role: true, system: true } },
      },
    });
    if (existing) {
      if (!this.isAttachable(existing, actor.system)) {
        throw new ConflictException('Email already exists');
      }
      if (!dto.attachExisting) {
        throw new ConflictException({
          statusCode: 409,
          message: 'This email already has a WeLinc account.',
          code: 'ACCOUNT_EXISTS',
          id: existing.id,
          name: existing.name,
          systems: otherSystems(existing.roles, actor.system),
        });
      }
      const attached = await this.attachExistingAccount(
        existing.id,
        roleAssignments,
        actor,
        recheck ? dto.reauthToken : null,
      );
      return { ...attached, setupEmailSent: false };
    }

    await validateEmailDomain(dto.email, this.production);

    // Nobody knows this password: the setup code is the only way in (spec 0009, AC-15)
    const passwordHash = await argon2.hash(
      crypto.randomBytes(32).toString('hex'),
    );

    let user: Prisma.UserGetPayload<{ select: typeof MANAGED_USER_SELECT }>;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        // Suite spec 0018: the roles are still live, and no Delete runs alongside
        await this.catalog.lockLiveRoles(
          tx,
          actor.system,
          roleAssignments.map((r) => r.role),
        );
        if (recheck) await this.useAdminAction(tx, actor, dto.reauthToken);
        const created = await tx.user.create({
          data: {
            name: dto.name.trim(),
            email: dto.email.trim().toLowerCase(),
            // An attach keeps the account's own contact; a blank one stores nothing
            contact: dto.contact || null,
            passwordHash,
            // AC-15: both start false; using the setup code turns them true (AC-12)
            passwordSet: false,
            emailVerified: false,
            isActive: dto.isActive ?? true,
            roles: {
              create: roleAssignments,
            },
          },
          select: MANAGED_USER_SELECT,
        });

        // AC-6: CREATED plus one ROLE_CHANGED per system granted
        await this.events.recordMany(tx, [
          change(created.id, actor, AccountEventType.CREATED),
          ...roleChanges(created.id, actor, [], created.roles),
        ]);
        return created;
      });
    } catch (error) {
      this.handlePrismaError(error);
    }

    await this.alerts.send(
      actor.id,
      this.grantAlerts(user.id, actor, roleAssignments, admins, true),
    );

    // The user is saved: a failed or refused send only sets setupEmailSent to false. An inactive
    // user's code works once an admin activates them, while it lives (AC-15).
    const setupEmailSent = await this.trySendPasswordCode(
      user,
      VerificationPurpose.PASSWORD_SETUP,
      { actorId: actor.id, meta: actor.meta },
    );

    return { ...this.mapScopedUser(user, actor.system), setupEmailSent };
  }

  /**
   * Suite spec 0013, AC-12b: the setup code for an account made outside the admin routes (the
   * `admin:recover --create` bootstrap). True when sent.
   */
  sendSetupCode(user: {
    id: string;
    name: string;
    email: string;
  }): Promise<boolean> {
    return this.trySendPasswordCode(user, VerificationPurpose.PASSWORD_SETUP);
  }

  /**
   * Issues a setup or reset code and emails it. True when sent; false when the limits refused it
   * or the email failed (both already logged without the address).
   */
  private async trySendPasswordCode(
    user: { id: string; name: string; email: string },
    purpose:
      | typeof VerificationPurpose.PASSWORD_SETUP
      | typeof VerificationPurpose.PASSWORD_RESET,
    from: CodeSender = {},
  ): Promise<boolean> {
    try {
      const result = await this.issuePasswordCode(user, purpose, from);
      return result.kind === 'sent';
    } catch (error) {
      if (error instanceof MailFailedError) return false;
      throw error;
    }
  }

  private issuePasswordCode(
    user: { id: string; name: string; email: string },
    purpose:
      | typeof VerificationPurpose.PASSWORD_SETUP
      | typeof VerificationPurpose.PASSWORD_RESET,
    from: CodeSender = {},
  ) {
    return this.codes.issue({
      userId: user.id,
      purpose,
      actorId: from.actorId,
      meta: from.meta,
      mail: {
        to: user.email,
        build: (code) =>
          passwordCodeEmail({
            purpose,
            name: user.name,
            code,
            portalHost: this.portalHost,
          }),
      },
    });
  }

  /** A notice email (AC-24). A failure is only logged, without the address. */
  private async notify(
    userId: string,
    kind: string,
    to: string,
    email: Email,
  ): Promise<void> {
    try {
      await this.mailService.sendMail({
        to,
        ...email,
        tag: `user=${userId} purpose=${kind}`,
      });
    } catch (error) {
      this.logger.error(
        `notice email failed user=${userId} purpose=${kind}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /** Active, not deleted, and not in `system` yet: the only accounts create may attach to. */
  private isAttachable(
    user: {
      isActive: boolean;
      deletedAt: Date | null;
      roles: RoleAssignment[];
    },
    system: SystemType,
  ): boolean {
    return (
      user.isActive &&
      !user.deletedAt &&
      !user.roles.some((r) => r.system === system)
    );
  }

  /**
   * Adds the caller's system roles only; password, name and other roles stay (AC-30).
   * `adminAction` is the reauth token to use when the roles give the admin role (spec 0013,
   * AC-14a), or null when they don't.
   */
  private async attachExistingAccount(
    userId: string,
    roleAssignments: RoleAssignment[],
    actor: AdminCaller,
    adminAction: unknown,
  ): Promise<ScopedUserResponse> {
    const user = await this.prisma.$transaction(async (tx) => {
      // Suite spec 0018: role rows before the account row, the members route's order
      await this.catalog.lockLiveRoles(
        tx,
        actor.system,
        roleAssignments.map((r) => r.role),
      );
      // Spec 0004, AC-13: the account row first, then everything is decided from a fresh read
      await lockAccount(tx, userId);
      // Spec 0013, AC-3: a suite admin holds no permanent system role
      if ((await this.admins.standing(userId, tx)).suiteAdmin) {
        throw suiteAdminNoRoles();
      }
      if (adminAction !== null) {
        await this.useAdminAction(tx, actor, adminAction);
      }
      // Decided again inside the transaction, so a deactivate or attach in between wins
      const current = await tx.user.findUnique({
        where: { id: userId },
        select: {
          isActive: true,
          deletedAt: true,
          roles: { select: { role: true, system: true } },
        },
      });
      if (!current || !this.isAttachable(current, actor.system)) {
        throw new ConflictException('Email already exists');
      }
      await this.catalog.assertWithinLimit(
        [...current.roles, ...roleAssignments],
        actor.system,
        tx,
      );
      await tx.userRoleAssignment.createMany({
        data: roleAssignments.map((r) => ({ userId, ...r })),
      });
      await this.events.recordMany(
        tx,
        roleChanges(userId, actor, current.roles, [
          ...current.roles,
          ...roleAssignments,
        ]),
      );
      return tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: MANAGED_USER_SELECT,
      });
    });

    await this.alerts.send(
      actor.id,
      this.grantAlerts(
        userId,
        actor,
        roleAssignments,
        await this.catalog.adminRoles(),
        false,
        true,
      ),
    );
    return this.mapScopedUser(user, actor.system);
  }

  async updateUser(
    userId: string,
    dto: UpdateUserDto,
    actor: AdminCaller,
  ): Promise<ScopedUserResponse & { setupEmailSent?: boolean }> {
    const userSelect = {
      id: true,
      name: true,
      email: true,
      passwordSet: true,
      isActive: true,
      deletedAt: true,
      roles: {
        select: {
          role: true,
          system: true,
          temporaryGrantId: true,
        },
      },
    } satisfies Prisma.UserSelect;

    // Outside the transaction: only the early 404 and the slow work (the DNS lookup).
    // Every decision about what changes is made from a fresh read inside the transaction below.
    const current = await this.prisma.user.findUnique({
      where: { id: userId },
      select: userSelect,
    });
    if (!current || current.deletedAt) {
      throw new NotFoundException('User not found');
    }
    assertInSystem(current, actor.system);

    const newName = dto.name?.trim();
    const requestedRoles = dto.roleAssignments
      ? this.normalizeRoleAssignments(dto.roleAssignments, true)
      : undefined;
    if (requestedRoles) {
      assertOwnSystemRoles(requestedRoles, actor.system);
      // Spec 0004, AC-10: UNKNOWN_ROLE, then ROLE_LIMIT, before the slow work below
      await this.catalog.assertRoleRules(requestedRoles, actor.system);
    }

    // A change of letter case only is no change (spec 0009, AC-21)
    const newEmail = dto.email?.trim().toLowerCase();
    if (newEmail && newEmail !== current.email.toLowerCase()) {
      // Your own email goes through /auth/profile/email, with a code (AC-21)
      if (actor.id === userId) {
        throw coded(
          HttpStatus.CONFLICT,
          'SELF_EMAIL',
          'Change your own email from your profile',
        );
      }
      await validateEmailDomain(newEmail, this.production);
      await this.assertEmailFree(newEmail, userId);
    }

    try {
      const { user, oldEmail, alerts } = await this.prisma.$transaction(
        async (tx) => {
          // Suite spec 0018: the requested roles' rows first (the members route's order)
          if (requestedRoles) {
            await this.catalog.lockLiveRoles(
              tx,
              actor.system,
              requestedRoles.map((r) => r.role),
            );
          }
          // Spec 0004, AC-13: lock the account, then read its roles again
          await lockAccount(tx, userId);
          const existingUser = await tx.user.findUnique({
            where: { id: userId },
            select: userSelect,
          });
          if (!existingUser || existingUser.deletedAt) {
            throw new NotFoundException('User not found');
          }
          assertInSystem(existingUser, actor.system);

          const isEmailChanging = !!(
            newEmail && newEmail !== existingUser.email.toLowerCase()
          );
          const admins = await this.catalog.adminRoles(tx);
          const target = await this.admins.standing(userId, tx);
          // Spec 0013, AC-14b: a suite admin's email changes only through their own inbox
          if (isEmailChanging && target.suiteAdmin) throw suiteAdminSelfOnly();
          // Another system's admin keeps their own sign in details (spec 0011, AC-28); a suite
          // admin acts across systems and rechecks their password instead (spec 0013, AC-14b)
          if (isEmailChanging && !actor.suite) {
            assertNotAdminElsewhere(existingUser.roles, actor.system, admins);
            // A system they were only taken off counts too: Reactivate gives it back
            const offIn = await offInSystems(tx, Object.values(SystemType), [
              userId,
            ]);
            const mine = await this.admins.standing(actor.id, tx);
            assertAdminsEverySystem(
              [
                ...existingUser.roles.map((r) => r.system),
                ...(offIn.get(userId) ?? []),
              ],
              [actor.system, ...mine.adminOf],
            );
          }
          const isNameChanging = !!newName && newName !== existingUser.name;
          const roleAssignments = requestedRoles
            ? replaceSystemRoles(
                existingUser.roles,
                requestedRoles,
                actor.system,
              )
            : undefined;
          if (roleAssignments) {
            await this.catalog.assertWithinLimit(
              roleAssignments,
              actor.system,
              tx,
            );
          }
          const areRolesChanging =
            !!roleAssignments &&
            rolesKey(roleAssignments) !== rolesKey(existingUser.roles);
          const isActiveChanging =
            typeof dto.isActive === 'boolean' &&
            dto.isActive !== existingUser.isActive;
          // Who does what: a suite admin only appoints or removes a system admin (the admin
          // role, also on a person who holds none yet) and acts only on admin accounts
          if (actor.suite) {
            const adminChange =
              areRolesChanging &&
              holdsAdmin(existingUser.roles, actor.system, admins) !==
                holdsAdmin(roleAssignments, actor.system, admins);
            if (areRolesChanging && !adminChange) throw notSystemAdmin();
            if (isNameChanging || isEmailChanging || isActiveChanging) {
              assertSuiteMayAct(actor, target);
            }
          }
          // A system admin switches the whole account only for a person no other system uses;
          // for anyone else Deactivate (PATCH users/:id/status) takes them off this system only
          if (
            isActiveChanging &&
            !actor.suite &&
            otherSystems(existingUser.roles, actor.system).length > 0
          ) {
            throw useStatusRoute();
          }

          if (actor.id === userId) {
            if (areRolesChanging) throw new ConflictException(SELF_ROLE);
            if (isActiveChanging && !dto.isActive) {
              throw new ConflictException(SELF_DEACTIVATE);
            }
          }
          // Spec 0013, AC-11: a temporary role is ended, never edited; AC-3: a suite admin
          // holds no permanent role; a suite admin is removed as one before deactivation
          if (
            areRolesChanging &&
            existingUser.roles.some(
              (r) => r.system === actor.system && !!r.temporaryGrantId,
            )
          ) {
            throw temporaryRole();
          }
          if (areRolesChanging && target.suiteAdmin) throw suiteAdminNoRoles();
          if (isActiveChanging && !dto.isActive && target.suiteAdmin) {
            throw isSuiteAdmin();
          }

          // An active admin who stops being one, by role or deactivation, must not be the last
          if (existingUser.isActive) {
            for (const system of adminSystems(existingUser.roles, admins)) {
              const losesAdmin =
                (isActiveChanging && dto.isActive === false) ||
                (areRolesChanging &&
                  !holdsAdmin(roleAssignments, system, admins));
              if (losesAdmin) await assertAnotherAdmin(tx, userId, system);
            }
          }

          // Spec 0013, AC-14a, AC-14b: one recheck covers giving the admin role and editing an
          // admin's email; the token is used once whatever the edit holds
          const roleAlerts = areRolesChanging
            ? await this.adminRoleAlerts(
                userId,
                existingUser.roles,
                roleAssignments,
                tx,
              )
            : [];
          const givesAdmin = roleAlerts.some(
            (a) => a.kind === 'ADMIN_ROLE_ADDED',
          );
          const before = new Set(
            existingUser.roles.map((r) => `${r.role}@${r.system}`),
          );
          const added = areRolesChanging
            ? roleAssignments.filter(
                (r) => !before.has(`${r.role}@${r.system}`),
              )
            : [];
          // AC-14c: every role a suite admin gives or takes rechecks their password
          const suiteGives = actor.suite === true && areRolesChanging;
          const emailOnAdmin = isEmailChanging && isAdmin(target);
          if (givesAdmin || emailOnAdmin || suiteGives) {
            await this.useAdminAction(tx, actor, dto.reauthToken);
          }
          const editAlerts: AdminAlert[] = [
            ...roleAlerts,
            ...(actor.suite
              ? this.grantAlerts(userId, actor, added, admins, false).filter(
                  (a) => a.kind === 'SUITE_ROLE_GIVEN',
                )
              : []),
            ...(areRolesChanging &&
            !actor.suite &&
            !roleAlerts.some((a) => a.roleSystem === actor.system) &&
            otherRolesKey(existingUser.roles, actor.system, admins) !==
              otherRolesKey(roleAssignments, actor.system, admins)
              ? [
                  {
                    kind: 'ROLES_CHANGED' as const,
                    targetId: userId,
                    systems: [actor.system],
                    roleSystem: actor.system,
                  },
                ]
              : []),
            ...(isEmailChanging
              ? [{ kind: 'ADMIN_EMAIL_CHANGED' as const, targetId: userId }]
              : []),
            ...(isActiveChanging
              ? [
                  {
                    kind: dto.isActive
                      ? ('REACTIVATED' as const)
                      : ('DEACTIVATED' as const),
                    targetId: userId,
                  },
                ]
              : []),
          ];

          const updated = await tx.user.update({
            where: { id: userId },
            data: {
              ...(isNameChanging ? { name: newName } : {}),
              // Confirmed at their next sign in (spec 0009, AC-21)
              ...(isEmailChanging
                ? { email: newEmail, emailVerified: false }
                : {}),
              ...(isActiveChanging ? { isActive: dto.isActive } : {}),
              // Only this system's rows that change: every other row, a temporary one or one
              // whose `created_at` the report reads as "since", stays as it is
              ...(areRolesChanging
                ? {
                    roles: {
                      deleteMany: existingUser.roles
                        .filter(
                          (r) =>
                            r.system === actor.system &&
                            !roleAssignments.some(
                              (n) => n.system === r.system && n.role === r.role,
                            ),
                        )
                        .map((r) => ({ system: r.system, role: r.role })),
                      create: added.map((r) => ({
                        role: r.role,
                        system: r.system,
                      })),
                    },
                  }
                : {}),
            },
            select: MANAGED_USER_SELECT,
          });

          const changes: EventInput[] = [];
          if (isNameChanging) {
            changes.push(
              change(userId, actor, AccountEventType.UPDATED, {
                field: 'name',
                oldValue: existingUser.name,
                newValue: newName,
              }),
            );
          }
          if (isEmailChanging) {
            changes.push(
              change(userId, actor, AccountEventType.UPDATED, {
                field: 'email',
                oldValue: existingUser.email,
                newValue: newEmail,
              }),
            );
          }
          if (areRolesChanging) {
            changes.push(
              ...roleChanges(
                userId,
                actor,
                existingUser.roles,
                roleAssignments,
              ),
            );
          }
          if (isActiveChanging) {
            changes.push(
              change(
                userId,
                actor,
                dto.isActive
                  ? AccountEventType.ACTIVATED
                  : AccountEventType.DEACTIVATED,
              ),
            );
          }
          await this.events.recordMany(tx, changes);
          if (isEmailChanging) {
            // AC-2: every live code of the user dies with the old address
            await this.codes.retireAll(tx, userId);
          }
          return {
            user: updated,
            oldEmail: isEmailChanging ? existingUser.email : null,
            alerts: editAlerts,
          };
        },
      );

      await this.alerts.send(actor.id, alerts);
      const answer = this.mapScopedUser(user, actor.system);
      if (oldEmail === null) return answer;

      // After the commit (AC-21): tell the old address; a pending setup gets a fresh code
      await this.notify(
        userId,
        'ADMIN_EMAIL_CHANGED',
        oldEmail,
        adminChangedEmailEmail({ name: user.name, newEmail: user.email }),
      );
      if (user.passwordSet) return answer;
      const setupEmailSent = await this.trySendPasswordCode(
        user,
        VerificationPurpose.PASSWORD_SETUP,
        { actorId: actor.id, meta: actor.meta },
      );
      return { ...answer, setupEmailSent };
    } catch (error) {
      if (isUniqueViolation(error)) throw emailTaken();
      if (isSuiteAdminNoRolesError(error)) throw suiteAdminNoRoles();
      this.handlePrismaError(error);
    }
  }

  /** 409 `EMAIL_TAKEN` when another account, deleted ones included, holds the address (AC-17, AC-21). */
  private async assertEmailFree(email: string, userId: string): Promise<void> {
    const holder = await this.prisma.user.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
        id: { not: userId },
      },
      select: { id: true },
    });
    if (holder) throw emailTaken();
  }

  async updateUserStatus(
    userId: string,
    dto: SetUserStatusDto & { reauthToken?: unknown },
    actor: AdminCaller,
  ): Promise<ScopedUserResponse> {
    if (!dto.isActive && actor.id === userId) {
      throw new ConflictException(SELF_DEACTIVATE);
    }
    // Who does what: a system admin takes a person another system also uses off their own
    // system only (their roles there go), and puts back what the last such step took
    if (!actor.suite) {
      const perSystem = await this.perSystemStatus(userId, dto, actor);
      if (perSystem) return perSystem;
    }

    let changed = false;
    const user = await this.prisma.$transaction(async (tx) => {
      // The account row before any admin role rows (spec 0004, AC-13 lock order)
      await lockAccount(tx, userId);
      const existing = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: {
          isActive: true,
          roles: { select: { role: true, system: true } },
        },
      });
      // A shared account may be deactivated: it blocks every system, and the web app says so
      assertInSystem(existing, actor.system);
      assertSuiteMayAct(actor, await this.admins.standing(userId, tx));
      // No change: no write and no change row
      if (existing.isActive === dto.isActive) {
        return tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: MANAGED_USER_SELECT,
        });
      }
      if (!dto.isActive) {
        // Spec 0013, AC-3: remove the suite admin row first
        if ((await this.admins.standing(userId, tx)).suiteAdmin) {
          throw isSuiteAdmin();
        }
        const admins = await this.catalog.adminRoles(tx);
        for (const system of adminSystems(existing.roles, admins)) {
          await assertAnotherAdmin(tx, userId, system);
        }
      }
      const updated = await tx.user.update({
        where: { id: userId },
        data: { isActive: dto.isActive },
        select: MANAGED_USER_SELECT,
      });
      changed = true;
      await this.events.record(
        tx,
        change(
          userId,
          actor,
          dto.isActive
            ? AccountEventType.ACTIVATED
            : AccountEventType.DEACTIVATED,
        ),
      );
      // Spec 0003 AC-4: deactivation ends every live session at once
      if (!dto.isActive) {
        await this.sessions.endAllForUser(
          tx,
          userId,
          SessionEndReason.DEACTIVATED,
          { endedById: actor.id, system: actor.system, ip: actor.meta?.ip },
        );
      }
      return updated;
    });

    if (changed) {
      await this.alerts.send(actor.id, [
        {
          kind: dto.isActive ? 'REACTIVATED' : 'DEACTIVATED',
          targetId: userId,
        },
      ]);
    }
    return this.mapScopedUser(user, actor.system);
  }

  /**
   * Who does what: "off in my system only". For a person who also holds roles in another system,
   * a system admin's Deactivate removes their roles in this system (one ROLE_CHANGED with
   * `field: "deactivated"` and the roles taken as `oldValue`); other systems, the account and
   * its sessions stay. Reactivate puts back the roles of the latest such event (`field:
   * "reactivated"`), with the password again when they include the admin role. Null when the
   * whole account path applies (a person only this system uses, or a whole account switched off).
   */
  private async perSystemStatus(
    userId: string,
    dto: SetUserStatusDto & { reauthToken?: unknown },
    actor: AdminCaller,
  ): Promise<ScopedUserResponse | null> {
    const system = actor.system;
    const found = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: {
        isActive: true,
        roles: { select: { role: true, system: true } },
      },
    });
    if (!found) return null;
    const holdsHere = found.roles.some((r) => r.system === system);
    const shared = otherSystems(found.roles, system).length > 0;
    if (holdsHere && (!shared || (dto.isActive && !found.isActive))) {
      return null;
    }
    if (!holdsHere && !dto.isActive)
      throw new NotFoundException('User not found');

    const { user, alerts } = await this.prisma.$transaction(async (tx) => {
      const admins = await this.catalog.adminRoles(tx);
      if (!dto.isActive) {
        await lockAccount(tx, userId);
        const existing = await tx.user.findFirst({
          where: { id: userId, deletedAt: null },
          select: {
            isActive: true,
            roles: { select: { role: true, system: true } },
          },
        });
        assertInSystem(existing, system);
        const taken = existing.roles
          .filter((r) => r.system === system)
          .map((r) => ({ role: r.role, system: r.system }));
        const kept = existing.roles
          .filter((r) => r.system !== system)
          .map((r) => ({ role: r.role, system: r.system }));
        if (existing.isActive && holdsAdmin(taken, system, admins)) {
          await assertAnotherAdmin(tx, userId, system);
        }
        await tx.userRoleAssignment.deleteMany({ where: { userId, system } });
        await this.events.record(
          tx,
          change(userId, actor, AccountEventType.ROLE_CHANGED, {
            field: 'deactivated',
            oldValue: rolesKey(taken),
            newValue: null,
            system,
          }),
        );
        return {
          user: await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: MANAGED_USER_SELECT,
          }),
          alerts: [
            ...(await this.adminRoleAlerts(
              userId,
              taken.concat(kept),
              kept,
              tx,
            )),
            {
              kind: 'SYSTEM_ACCESS_OFF',
              targetId: userId,
              systems: [system],
              roleSystem: system,
            },
          ] as AdminAlert[],
        };
      }

      const last = await tx.accountEvent.findFirst({
        where: { userId, system, type: AccountEventType.ROLE_CHANGED },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { field: true, oldValue: true },
      });
      if (last?.field !== 'deactivated' || !last.oldValue) {
        throw new NotFoundException('User not found');
      }
      const back = parseRolesKey(last.oldValue).filter(
        (r) => r.system === system,
      );
      // The role rows before the account row, as every assignment path (suite spec 0018)
      await this.catalog.lockLiveRoles(
        tx,
        system,
        back.map((r) => r.role),
      );
      await lockAccount(tx, userId);
      const existing = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: { roles: { select: { role: true, system: true } } },
      });
      if (!existing) throw new NotFoundException('User not found');
      const before = existing.roles.map((r) => ({
        role: r.role,
        system: r.system,
      }));
      // Given roles here since: nothing to put back
      if (before.some((r) => r.system === system) || back.length === 0) {
        return {
          user: await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: MANAGED_USER_SELECT,
          }),
          alerts: [] as AdminAlert[],
        };
      }
      const after = [...before, ...back];
      await this.catalog.assertWithinLimit(after, system, tx);
      // Spec 0013, AC-14a: giving the admin role back needs the actor's password again
      if (holdsAdmin(back, system, admins)) {
        await this.useAdminAction(tx, actor, dto.reauthToken);
      }
      await tx.userRoleAssignment.createMany({
        data: back.map((r) => ({ userId, role: r.role, system: r.system })),
      });
      await this.events.record(
        tx,
        change(userId, actor, AccountEventType.ROLE_CHANGED, {
          field: 'reactivated',
          oldValue: null,
          newValue: rolesKey(back),
          system,
        }),
      );
      return {
        user: await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: MANAGED_USER_SELECT,
        }),
        alerts: [
          ...(await this.adminRoleAlerts(userId, before, after, tx)),
          {
            kind: 'SYSTEM_ACCESS_ON',
            targetId: userId,
            systems: [system],
            roleSystem: system,
          },
        ] as AdminAlert[],
      };
    });

    await this.alerts.send(actor.id, alerts);
    return this.mapScopedUser(user, system);
  }

  /**
   * Who does what: a suite admin removes a person from every system in one step. All their
   * roles go (one ROLE_CHANGED per system), every session ends, and it always needs the suite
   * admin's password again (`ADMIN_ACTION`). The account itself stays, with no access anywhere.
   * No one removes themselves (`SELF_ROLE`), a suite admin (`IS_SUITE_ADMIN`) or the last
   * active admin of a system (`LAST_ADMIN`).
   */
  async removeAllAccess(
    userId: string,
    actor: SuiteScope,
    reauthToken: unknown,
  ): Promise<{ id: string; systems: SystemType[] }> {
    if (actor.id === userId) {
      throw coded(HttpStatus.CONFLICT, 'SELF_ROLE', SELF_ROLE);
    }

    const { systems, alerts } = await this.prisma.$transaction(async (tx) => {
      // The account row before any admin role rows (spec 0004, AC-13 lock order)
      await lockAccount(tx, userId);
      const existing = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: {
          isActive: true,
          roles: { select: { role: true, system: true } },
        },
      });
      if (!existing) throw new NotFoundException('User not found');
      const target = await this.admins.standing(userId, tx);
      // Who does what: removing someone from every system is for admin accounts only now
      assertSuiteMayAct(actor, target);
      if (target.suiteAdmin) throw isSuiteAdmin();
      const before = existing.roles.map((r) => ({
        role: r.role,
        system: r.system,
      }));
      const removed = [...new Set(before.map((r) => r.system))].sort();
      // Already without access: nothing changes, so no recheck, no event and no alert
      if (removed.length === 0) return { systems: removed, alerts: [] };
      if (existing.isActive) {
        const admins = await this.catalog.adminRoles(tx);
        for (const system of adminSystems(before, admins).sort()) {
          await assertAnotherAdmin(tx, userId, system);
        }
      }
      await this.useAdminAction(tx, actor, reauthToken);

      await tx.userRoleAssignment.deleteMany({ where: { userId } });
      await this.events.recordMany(tx, roleChanges(userId, actor, before, []));
      await this.sessions.endAllForUser(
        tx,
        userId,
        SessionEndReason.ADMIN_ENDED,
        { endedById: actor.id, ip: actor.meta?.ip },
      );
      return {
        systems: removed,
        alerts: [
          ...(await this.adminRoleAlerts(userId, before, [], tx)),
          ...removed.map((system): AdminAlert => ({
            kind: 'ACCESS_REMOVED',
            targetId: userId,
            systems: [system],
            roleSystem: system,
          })),
        ],
      };
    });

    await this.alerts.send(actor.id, alerts);
    return { id: userId, systems };
  }

  /**
   * Soft deletes an account. A suite admin (spec 0013, AC-17) may pass no system and may delete
   * a shared account; the last active admin rule still holds in every system.
   */
  async deleteUser(
    userId: string,
    actor: AccountScope,
  ): Promise<{ id: string }> {
    if (actor.id === userId) throw new ConflictException(SELF_DELETE);

    const alerts = await this.prisma.$transaction(async (tx) => {
      // The account row before any admin role rows (spec 0004, AC-13 lock order)
      await lockAccount(tx, userId);
      const existing = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: {
          isActive: true,
          roles: { select: { role: true, system: true } },
        },
      });
      assertInScope(existing, actor.system);
      if (!actor.suite && actor.system !== null) {
        assertNotShared(existing.roles, actor.system);
      }
      const target = await this.admins.standing(userId, tx);
      assertSuiteMayAct(actor, target);
      // Spec 0013, AC-3: remove the suite admin row first
      if (target.suiteAdmin) throw isSuiteAdmin();
      if (existing.isActive) {
        const admins = await this.catalog.adminRoles(tx);
        for (const system of adminSystems(existing.roles, admins)) {
          await assertAnotherAdmin(tx, userId, system);
        }
      }
      const now = new Date();
      await tx.user.update({
        where: { id: userId },
        data: {
          deletedAt: now,
          isActive: false,
          lockedAt: null,
        },
      });
      // Spec 0012, AC-13: a pending request closes as APPROVED by this admin, one DELETED
      const closed = await closePendingOnAdminDelete(tx, userId, actor, now);
      await this.events.record(
        tx,
        change(
          userId,
          actor,
          AccountEventType.DELETED,
          closed ? { reason: DELETION_REQUEST_REASON } : {},
        ),
      );
      // Spec 0003 AC-4
      await this.sessions.endAllForUser(tx, userId, SessionEndReason.DELETED, {
        endedById: actor.id,
        system: actor.system ?? undefined,
        ip: actor.meta?.ip,
      });
      // Spec 0013, AC-13: deleting an admin removes their admin role in each system
      return this.adminRoleAlerts(userId, existing.roles, [], tx);
    });

    await this.alerts.send(actor.id, alerts);
    return { id: userId };
  }

  /**
   * Spec 0012, AC-14: brings back an account in its grace period. It stays inactive with its
   * roles; an APPROVED request becomes RESTORED. Not deleted or already erased: 409.
   */
  async restoreUser(
    userId: string,
    actor: AccountScope,
  ): Promise<ScopedUserResponse> {
    const { user, alerts } = await this.prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      const existing = await tx.user.findFirst({
        where: { id: userId },
        select: {
          deletedAt: true,
          erasedAt: true,
          roles: {
            select: {
              role: true,
              system: true,
              systemRole: { select: { deletedAt: true } },
            },
          },
        },
      });
      assertInScope(existing, actor.system);
      assertSuiteMayAct(actor, await this.admins.standing(userId, tx));
      if (existing.deletedAt === null || existing.erasedAt !== null) {
        throw notRestorable();
      }
      // Suite spec 0018: a custom role archived during the grace period stays behind; the person
      // comes back with their other roles, or none
      const before = existing.roles.map((r) => ({
        role: r.role,
        system: r.system,
      }));
      const kept = existing.roles
        .filter((r) => r.systemRole.deletedAt === null)
        .map((r) => ({ role: r.role, system: r.system }));
      const dropped = existing.roles.filter(
        (r) => r.systemRole.deletedAt !== null,
      );
      if (dropped.length > 0) {
        await tx.userRoleAssignment.deleteMany({
          where: {
            userId,
            OR: dropped.map((r) => ({ system: r.system, role: r.role })),
          },
        });
      }
      const updated = await tx.user.update({
        where: { id: userId },
        data: { deletedAt: null, isActive: false },
        select: MANAGED_USER_SELECT,
      });
      await markRestored(tx, userId, actor, new Date());
      await this.events.recordMany(tx, [
        change(userId, actor, AccountEventType.RESTORED),
        ...roleChanges(userId, actor, before, kept),
      ]);
      // Spec 0013, AC-13: a restored admin holds their admin role again
      return {
        user: updated,
        alerts: [
          ...(await this.adminRoleAlerts(userId, [], kept, tx)),
          { kind: 'RESTORED' as const, targetId: userId },
        ],
      };
    });
    await this.alerts.send(actor.id, alerts);
    return this.mapScopedUser(user, actor.system);
  }

  /**
   * Public (spec 0009, AC-13). Sends nothing to an unknown, inactive or deleted user, and answers
   * the same message either way, also inside the wait or over the limit. An admin of one of the
   * user's systems instead gets 429 `CODE_SEND_LIMIT` or 503 `MAIL_FAILED`, and the send is
   * recorded as CODE_SENT once it succeeded. A setup code goes out while setup is pending.
   */
  async forgotPassword(
    email: string,
    caller: OptionalCaller = null,
    meta: RequestMeta = NO_META,
    reauthToken?: unknown,
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      select: {
        id: true,
        name: true,
        email: true,
        passwordSet: true,
        isActive: true,
        deletedAt: true,
        roles: { select: { system: true } },
      },
    });

    // Always the same answer, to prevent user enumeration
    if (!user || !user.isActive || user.deletedAt) {
      return { message: FORGOT_PASSWORD_MESSAGE };
    }

    const admins = caller ? await this.catalog.adminRoles() : null;
    const admin =
      caller &&
      admins &&
      user.roles.some((target) =>
        holdsAdmin(caller.roles, target.system, admins),
      )
        ? { id: caller.sub, email: caller.email, sid: caller.sid }
        : null;
    // Spec 0013, AC-6: an admin power needs a session that passed the emailed code
    if (admin && this.admins.codeRequired() && caller?.signInCodeAt === null) {
      throw adminCodeRequired();
    }

    // Spec 0013, AC-14b: an admin sending a code to an admin account rechecks their password
    const target = admin ? await this.admins.standing(user.id) : null;
    const onAdmin = target !== null && isAdmin(target);
    if (admin && onAdmin) {
      await this.prisma.$transaction((tx) =>
        this.passwords.consumeReauthToken(
          tx,
          typeof reauthToken === 'string' ? reauthToken : undefined,
          admin.id,
          admin.sid,
          ReauthPurpose.ADMIN_ACTION,
        ),
      );
    }

    // Forgot password sends a reset code; an admin's send is a new temporary password, only
    // while the person has not set their own (spec 0009, AC-38)
    const purpose =
      admin && !user.passwordSet
        ? VerificationPurpose.PASSWORD_SETUP
        : VerificationPurpose.PASSWORD_RESET;
    let result: Awaited<ReturnType<AuthService['issuePasswordCode']>>;
    try {
      // Spec 0011, AC-5: CODE_SENT (once RESET_SENT) names the admin who sent it
      result = await this.issuePasswordCode(user, purpose, {
        actorId: admin?.id,
        meta,
      });
    } catch (error) {
      if (error instanceof MailFailedError && !admin) {
        return { message: FORGOT_PASSWORD_MESSAGE };
      }
      throw error;
    }
    if (result.kind === 'limited') {
      if (admin) throw new CodeSendLimitError(result.retryAfter);
      return { message: FORGOT_PASSWORD_MESSAGE };
    }
    if (admin) {
      await this.alerts.send(admin.id, [
        { kind: 'ADMIN_CODE_SENT', targetId: user.id },
      ]);
    }
    return { message: FORGOT_PASSWORD_MESSAGE };
  }

  /** The active, not deleted user a public code route acts on, or null (AC-14). */
  private async codeUser(email: string): Promise<{ id: string } | null> {
    return this.prisma.user.findFirst({
      where: {
        email: email.trim().toLowerCase(),
        isActive: true,
        deletedAt: null,
      },
      select: { id: true },
    });
  }

  /**
   * AC-14: checks the live setup or reset code without using it up. Wrong tries count (AC-4), and
   * every refusal keeps the old message.
   */
  async verifyOtp(
    email: string,
    otp: string,
    meta: RequestMeta = NO_META,
  ): Promise<{ message: string }> {
    const user = await this.codeUser(email);
    if (!user) {
      throw new BadRequestException('Invalid or expired OTP');
    }
    const result = await this.codes.check({
      target: { userId: user.id, purposes: PASSWORD_CODES },
      code: otp,
      consume: false,
      meta,
    });
    if (result.kind !== 'right') {
      throw new BadRequestException('Invalid or expired OTP');
    }
    return { message: 'OTP is valid' };
  }

  /**
   * Public: a setup or reset code sets a new password (AC-12, AC-14). It also confirms the email,
   * marks the password set, ends a lockout and ends every session, in one transaction.
   */
  async otpResetPassword(
    email: string,
    otp: string,
    newPassword: string,
    meta: RequestMeta = NO_META,
  ): Promise<{ message: string }> {
    const user = await this.codeUser(email);
    if (!user) {
      throw new BadRequestException('Invalid or expired OTP');
    }

    // Slow work before the locks
    const passwordHash = await argon2.hash(newPassword);
    const result = await this.codes.check({
      target: { userId: user.id, purposes: PASSWORD_CODES },
      code: otp,
      consume: true,
      meta,
      onRight: async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: {
            passwordHash,
            emailVerified: true,
            passwordSet: true,
            // Completing a code also ends a lockout
            lockedAt: null,
            failedLoginAttempts: 0,
          },
        });
        // Spec 0011, AC-6: with the CODE_USED the check writes
        await this.events.record(tx, {
          userId: user.id,
          actorId: user.id,
          type: AccountEventType.PASSWORD_CHANGED,
          meta,
        });
        // Spec 0003 AC-4: a code reset ends every session of the user
        await this.sessions.endAllForUser(
          tx,
          user.id,
          SessionEndReason.PASSWORD_CHANGED,
          { ip: meta.ip },
        );
      },
    });
    if (result.kind !== 'right') {
      throw new BadRequestException('Invalid or expired OTP');
    }

    return { message: 'Password has been reset successfully.' };
  }

  /** The signed in user, with only the roles of `system`, the token's `aud` (spec 0004, AC-17). */
  async getCurrentUser(
    userId: string,
    system: SystemType,
  ): Promise<ManagedUserResponse & { pendingEmail: string | null }> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: MANAGED_USER_SELECT,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const mapped = this.mapManagedUser(user);
    // Spec 0009, AC-20: the address of a live email change, or null
    const pending = await this.codes.liveCode(userId, EMAIL_CHANGE);
    return {
      ...mapped,
      roles: mapped.roles.filter((r) => r.system === system),
      pendingEmail: pending?.newEmail ?? null,
    };
  }

  async updateOwnProfile(
    userId: string,
    dto: UpdateProfileDto,
    meta: RequestMeta = NO_META,
  ): Promise<ManagedUserResponse> {
    await this.ensureUserExists(userId);

    const user = await this.prisma.$transaction(async (tx) => {
      const before = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { name: true, contact: true },
      });
      const name = dto.name != null ? dto.name.trim() : undefined;
      const contact =
        dto.contact != null ? dto.contact.trim() || null : undefined;
      const updated = await tx.user.update({
        where: { id: userId },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(contact !== undefined ? { contact } : {}),
        },
        select: MANAGED_USER_SELECT,
      });
      // Spec 0011, AC-6: your own rename, in the same transaction
      if (name !== undefined && name !== before.name) {
        await this.events.record(
          tx,
          change(
            userId,
            { id: userId, email: updated.email, meta },
            AccountEventType.UPDATED,
            { field: 'name', oldValue: before.name, newValue: name },
          ),
        );
      }
      // Spec 0012, AC-20: the phone is a plain contact field, and its changes are logged
      if (contact !== undefined && contact !== before.contact) {
        await this.events.record(
          tx,
          change(
            userId,
            { id: userId, email: updated.email, meta },
            AccountEventType.UPDATED,
            { field: 'contact', oldValue: before.contact, newValue: contact },
          ),
        );
      }
      return updated;
    });

    return this.mapManagedUser(user);
  }

  /**
   * Spec 0009, AC-17, AC-19: start changing your own email, or resend the pending change's code
   * when `newEmail` is the pending address. `users.email` stays until the code is used. The old
   * address is told when a change starts (not on a resend).
   */
  async startEmailChange(
    userId: string,
    dto: StartEmailChangeDto,
    sid: string,
    meta: RequestMeta = NO_META,
  ): Promise<{ pendingEmail: string; expiresAt: string; resendAfter: number }> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { id: true, name: true, email: true },
    });
    if (!user) throw new NotFoundException('User not found');
    // Spec 0012, AC-2: the shared recheck and its lockout
    await this.passwords.verifyOwnPassword({
      userId,
      password: dto.currentPassword,
      reason: PasswordCheckReason.EMAIL_CHANGE,
      sid,
      meta,
    });

    const newEmail = dto.newEmail.trim().toLowerCase();
    if (newEmail === user.email.toLowerCase()) {
      throw coded(
        HttpStatus.BAD_REQUEST,
        'SAME_EMAIL',
        'That is already your email',
      );
    }
    await validateEmailDomain(newEmail, this.production);
    await this.assertEmailFree(newEmail, userId);

    const pending = await this.codes.liveCode(userId, EMAIL_CHANGE);
    const isResend = pending?.newEmail === newEmail;
    const result = await this.codes.issue({
      userId,
      purpose: VerificationPurpose.EMAIL_CHANGE,
      newEmail,
      meta,
      mail: {
        to: newEmail,
        build: (code) => emailChangeCodeEmail({ name: user.name, code }),
      },
    });
    if (result.kind === 'limited') {
      throw new CodeSendLimitError(result.retryAfter);
    }
    if (!isResend) {
      await this.notify(
        userId,
        'EMAIL_CHANGE_STARTED',
        user.email,
        emailChangeStartedEmail({ name: user.name, newEmail }),
      );
    }
    return {
      pendingEmail: newEmail,
      expiresAt: result.expiresAt.toISOString(),
      resendAfter: result.resendAfter,
    };
  }

  /**
   * Spec 0009, AC-18: the right code moves `users.email` to the pending address and confirms it,
   * retires every other live code and records the change, all under the user row lock. Sessions
   * stay. Taken by someone else meanwhile: 409 `EMAIL_TAKEN` and the pending change is retired.
   */
  async verifyEmailChange(
    userId: string,
    code: string,
    meta: RequestMeta = NO_META,
  ): Promise<ManagedUserResponse> {
    let result: CheckResult<{ oldEmail: string; name: string }>;
    try {
      result = await this.codes.check({
        target: { userId, purposes: EMAIL_CHANGE },
        code,
        consume: true,
        meta,
        onRight: async (tx, row) => {
          // The old address, read inside the transaction before the update (Value sourcing)
          const before = await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: { email: true, name: true },
          });
          await tx.user.update({
            where: { id: userId },
            data: { email: row.newEmail!, emailVerified: true },
          });
          await this.codes.retireAll(tx, userId);
          await this.events.record(
            tx,
            change(
              userId,
              { id: userId, email: before.email, meta },
              AccountEventType.UPDATED,
              {
                field: 'email',
                oldValue: before.email,
                newValue: row.newEmail,
              },
            ),
          );
          return { oldEmail: before.email, name: before.name };
        },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      await this.prisma.$transaction((tx) =>
        this.codes.retire(tx, userId, EMAIL_CHANGE),
      );
      throw emailTaken();
    }
    if (result.kind === 'wrong') throw invalidCode(result.attemptsLeft);
    if (result.kind === 'dead') throw codeExpired();

    const newEmail = result.row.newEmail!;
    await this.notify(
      userId,
      'EMAIL_CHANGED',
      result.value.oldEmail,
      emailChangedEmail({ name: result.value.name, newEmail }),
    );
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: MANAGED_USER_SELECT,
    });
    return this.mapManagedUser(user);
  }

  /** Spec 0009, AC-19: drop the pending change; 204 also when none exists. */
  async cancelEmailChange(userId: string): Promise<void> {
    await this.prisma.$transaction((tx) =>
      this.codes.retire(tx, userId, EMAIL_CHANGE),
    );
  }

  /** `currentSid` is the caller's own session, the one a password change keeps (spec 0003 AC-4). */
  async changeOwnPassword(
    userId: string,
    dto: ChangePasswordDto,
    currentSid: string,
    meta: RequestMeta = NO_META,
  ): Promise<ManagedUserResponse> {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException(
        'New password and confirm password do not match',
      );
    }
    if (!STRONG_PASSWORD.test(dto.newPassword)) {
      throw coded(
        HttpStatus.BAD_REQUEST,
        'WEAK_PASSWORD',
        STRONG_PASSWORD_MESSAGE,
      );
    }

    // Spec 0012, AC-2: the shared recheck and its lockout
    await this.passwords.verifyOwnPassword({
      userId,
      password: dto.currentPassword,
      reason: PasswordCheckReason.PASSWORD_CHANGE,
      sid: currentSid,
      meta,
    });

    const passwordHash = await argon2.hash(dto.newPassword);
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      // An emailed reset code or temporary password can no longer replace the new password
      await this.codes.retire(tx, userId, PASSWORD_CODES);
      // Spec 0003 AC-4: every other session of the user ends; this one stays
      await this.sessions.endAllForUser(
        tx,
        userId,
        SessionEndReason.PASSWORD_CHANGED,
        { exceptSid: currentSid, ip: meta.ip },
      );
      // Spec 0011, AC-6
      await this.events.record(tx, {
        userId,
        actorId: userId,
        type: AccountEventType.PASSWORD_CHANGED,
        sessionId: currentSid,
        meta,
      });
      return tx.user.update({
        where: { id: userId },
        data: { passwordHash },
        select: MANAGED_USER_SELECT,
      });
    });

    return this.mapManagedUser(updated);
  }

  async uploadProfilePicture(
    userId: string,
    file: {
      originalname: string;
      buffer: Buffer;
      size: number;
      mimetype: string;
    },
    meta: RequestMeta = NO_META,
  ): Promise<ManagedUserResponse> {
    const ending = imageEnding(file.buffer);
    if (!ending) throw new BadRequestException('Only image files are allowed');
    await this.ensureUserExists(userId);

    const profilePicture = await savePicture(userId, ending, file.buffer);
    try {
      return await this.setPicture(userId, profilePicture, meta);
    } catch (error) {
      // The old picture stays; the new file has no row naming it
      await this.dropPicture(userId, profilePicture);
      throw error;
    }
  }

  /** Suite spec 0021, AC-3: back to initials. With no picture, nothing changes. */
  removeProfilePicture(
    userId: string,
    meta: RequestMeta = NO_META,
  ): Promise<ManagedUserResponse> {
    return this.setPicture(userId, null, meta);
  }

  /** Changes the row first, then deletes the file it replaced (AC-5). */
  private async setPicture(
    userId: string,
    profilePicture: string | null,
    meta: RequestMeta,
  ): Promise<ManagedUserResponse> {
    const { user, replaced } = await this.prisma.$transaction(async (tx) => {
      // Two uploads at once each delete the picture they replaced, never the newer one
      await lockAccount(tx, userId);
      const before = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: MANAGED_USER_SELECT,
      });
      if (!before) throw new NotFoundException('User not found');
      if (before.profilePicture === profilePicture) {
        return { user: before, replaced: null };
      }
      const updated = await tx.user.update({
        where: { id: userId },
        data: { profilePicture },
        select: MANAGED_USER_SELECT,
      });
      // Spec 0011, AC-6
      await this.events.record(tx, {
        userId,
        actorId: userId,
        type: AccountEventType.PICTURE_CHANGED,
        meta,
      });
      return { user: updated, replaced: before.profilePicture };
    });
    await this.dropPicture(userId, replaced);
    return this.mapManagedUser(user);
  }

  /** A file that can't be deleted never fails the request; erasure removes it later. */
  private async dropPicture(
    userId: string,
    stored: string | null,
  ): Promise<void> {
    try {
      await deletePicture(userId, stored);
    } catch (error) {
      this.logger.error(
        `picture removal failed user=${userId}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  async getProfileSummary(userId: string) {
    await this.ensureUserExists(userId);
    return {
      totalLogs: 0,
      logsThisMonth: 0,
      inProgress: 0,
      completed: 0,
      totalCards: 0,
    };
  }

  private normalizeRoleAssignments(
    roleAssignments: RoleAssignmentDto[],
    allowEmpty = false,
  ): RoleAssignment[] {
    if (roleAssignments.length === 0 && !allowEmpty) {
      throw new BadRequestException('At least one role assignment is required');
    }

    const seen = new Set<string>();
    const normalized = roleAssignments.map((assignment) => ({
      role: assignment.role,
      system: assignment.system,
    }));

    for (const assignment of normalized) {
      const key = `${assignment.role}:${assignment.system}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          'Duplicate role assignments are not allowed',
        );
      }
      seen.add(key);
    }

    return normalized;
  }

  /**
   * One system's view of a person (spec 0011, AC-26), or with `system` null (a suite admin,
   * spec 0013 AC-17) every system's roles and no `otherSystems`.
   */
  private mapScopedUser(
    user: ManagedUserRecord,
    system: SystemType | null,
  ): ScopedUserResponse {
    const mapped = this.mapManagedUser(user);
    const inScope = user.roles.filter(
      (r) => system === null || r.system === system,
    );
    const ends = inScope
      .map((r) => r.temporaryGrant?.expiresAt)
      .filter((at): at is Date => at instanceof Date)
      .sort((a, b) => b.getTime() - a.getTime());
    return {
      ...mapped,
      roles: mapped.roles.filter((r) => system === null || r.system === system),
      otherSystems: system === null ? [] : otherSystems(user.roles, system),
      temporaryUntil: ends[0] ? ends[0].toISOString() : null,
    };
  }

  private mapManagedUser(user: ManagedUserRecord): ManagedUserResponse {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      passwordSet: user.passwordSet,
      contact: user.contact,
      profilePicture: user.profilePicture,
      isActive: user.isActive,
      isLocked: lockActive(user.lockedAt),
      lockedAt: lockActive(user.lockedAt) ? user.lockedAt!.toISOString() : null,
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
      roles: user.roles.map((role) => ({
        role: role.role,
        system: role.system,
      })),
    };
  }

  private async ensureUserExists(userId: string): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { id: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }
  }

  private handlePrismaError(error: unknown): never {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: string }).code;
      if (code === 'P2002') {
        throw new ConflictException('Email already exists');
      }
    }

    throw error as Error;
  }
}
