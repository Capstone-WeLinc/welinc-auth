import {
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AccountEventType,
  DeletionRequestStatus,
  Prisma,
  ReauthPurpose,
  SessionEndReason,
  SystemType,
} from '@prisma/client';
import type { Env } from '../../config/env';
import { MailService } from '../../shared/mail.service';
import { PrismaService } from '../../shared/prisma.service';
import type { Email } from '../codes/code-emails';
import { coded } from '../errors';
import { AccountEventsService } from '../events/account-events.service';
import {
  DELETION_REQUEST_REASON,
  PasswordCheckReason,
} from '../events/event-types';
import type { RequestMeta } from '../events/request-meta';
import { PasswordCheckService } from '../reauth/password-check.service';
import { CatalogService } from '../roles/catalog.service';
import { SessionService } from '../sessions/session.service';
import { adminSystems, assertAnotherAdmin, lockAccount } from '../user-changes';
import type { AccountScope } from '../user-scope';
import { isSuiteAdmin, notAnAdmin, notSuiteAdmin } from '../admin/admin-errors';
import { AdminAlertsService } from '../admin/admin-alerts.service';
import { AdminStandingService, isAdmin } from '../admin/admin-standing.service';
import {
  accountClosedEmail,
  accountClosedForAdminsEmail,
  accountRestoredEmail,
  requestCancelledEmail,
  selfDeletedEmail,
  selfDeletedForAdminsEmail,
} from './deletion-emails';

type Tx = Prisma.TransactionClient;

/** The signed in person acting on their own account. */
export type SelfCaller = { sub: string; sid: string; meta: RequestMeta };

/** Spec 0012, API surface: a request as every route answers it. */
export type DeletionRequestView = {
  id: string;
  status: DeletionRequestStatus;
  reason: string | null;
  requestedAt: string;
  decidedAt: string | null;
  decisionNote: string | null;
  eraseAfter: string | null;
  user?: { id: string; name: string; email: string; systems: SystemType[] };
  /** Spec 0013, AC-21: suite view only; no other active admin of the person's systems. */
  orphan?: boolean;
};

/** One account in its grace period (AC-9, `view=grace`). */
export type GraceItem = {
  user: { id: string; name: string; email: string };
  deletedAt: string;
  eraseAfter: string;
  requestId: string | null;
  /** Spec 0013, AC-21: suite view only. */
  orphan?: boolean;
};

export type Page<T> = { data: T[]; nextCursor: string | null };

export const REASON_MAX = 500;
const DAY_MS = 86_400_000;

const REQUEST_SELECT = {
  id: true,
  userId: true,
  status: true,
  reason: true,
  requestedAt: true,
  decidedAt: true,
  decisionNote: true,
} satisfies Prisma.AccountDeletionRequestSelect;

type RequestRow = Prisma.AccountDeletionRequestGetPayload<{
  select: typeof REQUEST_SELECT;
}>;

export const validationFailed = (message: string) =>
  coded(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', message);
export const notRestorable = () =>
  coded(
    HttpStatus.CONFLICT,
    'NOT_RESTORABLE',
    'Only a deleted account that is not erased yet can be restored',
  );

/** The person's trimmed reason, null when empty (AC-4). */
export function cleanReason(reason: unknown): string | null {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string') {
    throw validationFailed('reason must be text');
  }
  const trimmed = reason.trim();
  if (trimmed.length > REASON_MAX) {
    throw validationFailed(`reason must be at most ${REASON_MAX} characters`);
  }
  return trimmed || null;
}

/** The admin's note on a reject, 1 to 500 characters after trimming (AC-12). */
export function cleanNote(note: unknown): string {
  const trimmed = typeof note === 'string' ? note.trim() : '';
  if (trimmed.length < 1 || trimmed.length > REASON_MAX) {
    throw validationFailed(`note must be from 1 to ${REASON_MAX} characters`);
  }
  return trimmed;
}

/** `limit` 1 to 100, default 50 (AC-9). */
export function parseLimit(raw: unknown): number {
  if (raw === undefined) return 50;
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)) {
    throw validationFailed('limit must be a whole number from 1 to 100');
  }
  const limit = Number(raw);
  if (limit < 1 || limit > 100) {
    throw validationFailed('limit must be a whole number from 1 to 100');
  }
  return limit;
}

/**
 * Spec 0012: the person's deletion request, the admin decisions and the emails that go with
 * them. Every path that changes a request or its account locks the `users` row first
 * (`lockAccount`), then the request row, and moves status only from the state it expects.
 */
@Injectable()
export class DeletionService {
  private readonly logger = new Logger(DeletionService.name);
  /** The notice emails waiting to go out, one after another (see `send`). */
  private mailQueue: Promise<void> = Promise.resolve();
  private readonly graceDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: AccountEventsService,
    private readonly catalog: CatalogService,
    private readonly sessions: SessionService,
    private readonly passwords: PasswordCheckService,
    private readonly mail: MailService,
    config: ConfigService<Env, true>,
    private readonly admins: AdminStandingService,
    private readonly alerts: AdminAlertsService,
  ) {
    this.graceDays = config.get('ACCOUNT_ERASURE_GRACE_DAYS', { infer: true });
  }

  /** When a soft deleted account is erased (Value sourcing: computed at read time). */
  eraseAfter(deletedAt: Date): Date {
    return new Date(deletedAt.getTime() + this.graceDays * DAY_MS);
  }

  /**
   * AC-1, AC-2: recheck the password, then hand out a reauth token for `purpose`, bound to the
   * caller's session. Spec 0013, AC-14, AC-14a: `profile` (the bearer route) takes
   * `ACCOUNT_DELETION` from anyone and `ADMIN_ACTION` from an admin; `admin` (the portal's cookie
   * route) takes `ADMIN_ACTION` from an admin and `TEMPORARY_ACCESS` from a suite admin. The
   * standing is checked before the password, so a refused purpose never counts a try.
   */
  async verifyPassword(
    caller: SelfCaller,
    password: unknown,
    purpose: unknown,
    route: 'profile' | 'admin' = 'profile',
  ): Promise<{ reauthToken: string; expiresAt: string }> {
    const allowed: ReauthPurpose[] =
      route === 'profile'
        ? [ReauthPurpose.ACCOUNT_DELETION, ReauthPurpose.ADMIN_ACTION]
        : [ReauthPurpose.ADMIN_ACTION, ReauthPurpose.TEMPORARY_ACCESS];
    if (!allowed.includes(purpose as ReauthPurpose)) {
      throw validationFailed(`purpose must be ${allowed.join(' or ')}`);
    }
    const chosen = purpose as ReauthPurpose;
    if (typeof password !== 'string' || password.length === 0) {
      throw validationFailed('password is required');
    }
    if (chosen !== ReauthPurpose.ACCOUNT_DELETION) {
      const standing = await this.admins.standing(caller.sub);
      if (chosen === ReauthPurpose.TEMPORARY_ACCESS) {
        if (!standing.suiteAdmin) throw notSuiteAdmin();
      } else if (!isAdmin(standing)) {
        throw notAnAdmin();
      }
    }
    await this.passwords.verifyOwnPassword({
      userId: caller.sub,
      password,
      reason: PasswordCheckReason[chosen],
      sid: caller.sid,
      meta: caller.meta,
    });
    return this.passwords.issueReauthToken(caller.sub, caller.sid, chosen);
  }

  /**
   * The person deletes their own account at once (no approval, no undo): password recheck
   * (wrong tries share the sign in lockout), then in one transaction the account is soft
   * deleted, every session ends and DELETED is recorded with the person as actor. Refused
   * before the password is checked: a suite admin (IS_SUITE_ADMIN). Refused after it: the last
   * active admin of a system (LAST_ADMIN). Systems hear it from the directory feed (`deleted`),
   * which in VRMS takes them off every open ticket and tells the Chief and Admin.
   */
  async deleteOwnAccount(
    caller: SelfCaller,
    password: unknown,
  ): Promise<{ deletedAt: string }> {
    if (typeof password !== 'string' || password.length === 0) {
      throw validationFailed('password is required');
    }
    if ((await this.admins.standing(caller.sub)).suiteAdmin) {
      throw isSuiteAdmin();
    }
    await this.passwords.verifyOwnPassword({
      userId: caller.sub,
      password,
      reason: PasswordCheckReason[ReauthPurpose.ACCOUNT_DELETION],
      sid: caller.sid,
      meta: caller.meta,
    });
    return this.closeOwnAccount(caller, null);
  }

  /**
   * The old two step route (`POST profile/deletion-request` with a reauth token from
   * `verify-password`), kept so an older app build still works: it now deletes at once too.
   */
  async request(
    caller: SelfCaller,
    reauthToken: unknown,
    rawReason: unknown,
  ): Promise<{ deletedAt: string }> {
    cleanReason(rawReason);
    if ((await this.admins.standing(caller.sub)).suiteAdmin) {
      throw isSuiteAdmin();
    }
    return this.closeOwnAccount(
      caller,
      typeof reauthToken === 'string' ? reauthToken : '',
    );
  }

  /** One transaction: lock, refusals, (the token), soft delete, event, sessions. Then emails. */
  private async closeOwnAccount(
    caller: SelfCaller,
    reauthToken: string | null,
  ): Promise<{ deletedAt: string }> {
    const userId = caller.sub;
    const done = await this.prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      const person = await this.person(tx, userId);
      if (!person) throw new NotFoundException('User not found');
      if ((await this.admins.standing(userId, tx)).suiteAdmin) {
        throw isSuiteAdmin();
      }
      const admins = await this.catalog.adminRoles(tx);
      for (const system of adminSystems(person.roles, admins)) {
        await assertAnotherAdmin(tx, userId, system);
      }
      if (reauthToken !== null) {
        await this.passwords.consumeReauthToken(
          tx,
          reauthToken || undefined,
          userId,
          caller.sid,
          ReauthPurpose.ACCOUNT_DELETION,
        );
      }
      const now = new Date();
      await tx.user.update({
        where: { id: userId },
        data: { deletedAt: now, isActive: false, lockedAt: null },
      });
      // An old pending request (from before deletion was immediate) closes with it
      await tx.accountDeletionRequest.updateMany({
        where: { userId, status: DeletionRequestStatus.PENDING },
        data: {
          status: DeletionRequestStatus.APPROVED,
          decidedById: userId,
          decidedAt: now,
        },
      });
      await this.events.record(tx, {
        userId,
        actorId: userId,
        type: AccountEventType.DELETED,
        reason: DELETION_REQUEST_REASON,
        sessionId: caller.sid,
        meta: caller.meta,
      });
      await this.sessions.endAllForUser(tx, userId, SessionEndReason.DELETED, {
        endedById: userId,
        ip: caller.meta.ip,
      });
      return { person, deletedAt: now };
    });

    const { person, deletedAt } = done;
    const eraseAfter = this.eraseAfter(deletedAt);
    await this.send(userId, 'ACCOUNT_DELETED_SELF', person.email, () =>
      selfDeletedEmail({ name: person.name, eraseAfter }),
    );
    const others = await this.adminsOf(systemsOf(person.roles), [userId]);
    for (const admin of others) {
      await this.send(admin.id, 'ACCOUNT_DELETED_SELF_ADMIN', admin.email, () =>
        selfDeletedForAdminsEmail({
          adminName: admin.name,
          personName: person.name,
          personEmail: person.email,
        }),
      );
    }
    return { deletedAt: deletedAt.toISOString() };
  }

  /** AC-6: the person's latest request, or null. */
  async own(userId: string): Promise<{ request: DeletionRequestView | null }> {
    const row = await this.prisma.accountDeletionRequest.findFirst({
      where: { userId },
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      select: { ...REQUEST_SELECT, user: { select: { deletedAt: true } } },
    });
    if (!row) return { request: null };
    return { request: this.view(row, row.user.deletedAt) };
  }

  /** AC-7: cancels a pending request; nothing to cancel is not an error. */
  async cancel(caller: SelfCaller): Promise<void> {
    const userId = caller.sub;
    const person = await this.prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      const { count } = await tx.accountDeletionRequest.updateMany({
        where: { userId, status: DeletionRequestStatus.PENDING },
        data: {
          status: DeletionRequestStatus.CANCELLED,
          cancelledAt: new Date(),
        },
      });
      if (count === 0) return null;
      await this.events.record(tx, {
        userId,
        actorId: userId,
        type: AccountEventType.DELETION_CANCELLED,
        sessionId: caller.sid,
        meta: caller.meta,
      });
      return this.person(tx, userId);
    });
    if (person) {
      await this.send(userId, 'DELETION_CANCELLED', person.email, () =>
        requestCancelledEmail({ name: person.name }),
      );
    }
  }

  /**
   * Suite spec 0019, AC-7: how many requests are pending, with the same filter as `list`'s
   * pending view: every one for `null` (a suite admin), else those of people holding a role in
   * one of `systems`.
   */
  pendingCount(systems: SystemType[] | null): Promise<number> {
    return this.prisma.accountDeletionRequest.count({
      where: {
        status: DeletionRequestStatus.PENDING,
        user: {
          deletedAt: null,
          ...(systems === null
            ? {}
            : { roles: { some: { system: { in: systems } } } }),
        },
      },
    });
  }

  /**
   * The AC-10 emails after an approval or an admin delete: the person gets the erasure date, the
   * admins of their systems (except the decider) are told who did it.
   */
  async notifyClosed(
    person: {
      id: string;
      name: string;
      email: string;
      roles: { system: SystemType }[];
    },
    deletedAt: Date,
    actor: AccountScope,
  ): Promise<void> {
    const eraseAfter = this.eraseAfter(deletedAt);
    await this.send(person.id, 'ACCOUNT_CLOSED', person.email, () =>
      accountClosedEmail({ name: person.name, eraseAfter }),
    );
    const decider = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { name: true },
    });
    const admins = await this.adminsOf(systemsOf(person.roles), [
      person.id,
      actor.id,
    ]);
    for (const admin of admins) {
      await this.send(admin.id, 'ACCOUNT_CLOSED_ADMIN', admin.email, () =>
        accountClosedForAdminsEmail({
          adminName: admin.name,
          personName: person.name,
          personEmail: person.email,
          deciderName: decider?.name ?? 'An admin',
          eraseAfter,
        }),
      );
    }
  }

  /** AC-13: the AC-10 emails after `DELETE /auth/users/:id`, read after its commit. */
  async notifyAdminDelete(userId: string, actor: AccountScope): Promise<void> {
    const person = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        deletedAt: true,
        roles: { select: { system: true } },
      },
    });
    if (!person?.deletedAt) return;
    await this.notifyClosed(person, person.deletedAt, actor);
  }

  /** AC-14: the restored email. */
  async notifyRestored(userId: string): Promise<void> {
    const person = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });
    if (!person) return;
    await this.send(userId, 'ACCOUNT_RESTORED', person.email, () =>
      accountRestoredEmail({ name: person.name }),
    );
  }

  /**
   * Spec 0013, Value sourcing "orphan": the person holds no role now, or no system they hold has
   * an active, not deleted admin other than them.
   */
  async orphans(
    people: { id: string; roles: { system: SystemType }[] }[],
  ): Promise<Set<string>> {
    const holders = await this.prisma.userRoleAssignment.findMany({
      where: {
        temporaryGrantId: null,
        systemRole: { isSystemAdmin: true },
        user: { isActive: true, deletedAt: null },
      },
      select: { userId: true, system: true },
    });
    const bySystem = new Map<SystemType, Set<string>>();
    for (const h of holders) {
      const set = bySystem.get(h.system) ?? new Set<string>();
      set.add(h.userId);
      bySystem.set(h.system, set);
    }
    const result = new Set<string>();
    for (const person of people) {
      const covered = person.roles.some((role) =>
        [...(bySystem.get(role.system) ?? [])].some((id) => id !== person.id),
      );
      if (!covered) result.add(person.id);
    }
    return result;
  }

  private async person(
    tx: Tx,
    userId: string,
    includeDeleted = false,
  ): Promise<Person | null> {
    return tx.user.findFirst({
      where: { id: userId, ...(includeDeleted ? {} : { deletedAt: null }) },
      select: PERSON_SELECT,
    });
  }

  /**
   * Active, not deleted holders of the admin role of any of `systems`, minus `except`
   * (Value sourcing: `system_roles.is_system_admin`).
   */
  private adminsOf(
    systems: SystemType[],
    except: string[],
  ): Promise<{ id: string; name: string; email: string }[]> {
    if (systems.length === 0) return Promise.resolve([]);
    return this.prisma.user.findMany({
      where: {
        id: { notIn: except },
        isActive: true,
        deletedAt: null,
        roles: {
          some: {
            system: { in: systems },
            systemRole: { isSystemAdmin: true },
          },
        },
      },
      select: { id: true, name: true, email: true },
      orderBy: { id: 'asc' },
    });
  }

  private view(row: RequestRow, deletedAt: Date | null): DeletionRequestView {
    return {
      id: row.id,
      status: row.status,
      reason: row.reason,
      requestedAt: row.requestedAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decisionNote: row.decisionNote,
      eraseAfter:
        row.status === DeletionRequestStatus.APPROVED && deletedAt
          ? this.eraseAfter(deletedAt).toISOString()
          : null,
    };
  }

  private withUser(
    view: DeletionRequestView,
    person: Person,
  ): DeletionRequestView {
    return {
      ...view,
      user: {
        id: person.id,
        name: person.name,
        email: person.email,
        systems: systemsOf(person.roles),
      },
    };
  }

  /** A notice email after commit. A failure is logged without the address and never thrown. */
  /**
   * Queues one notice email and returns at once. Mails go out one after another in the
   * background, so a request never waits on SMTP (about 2 s a mail, so a person with admins in
   * two systems used to run past the gateway's 60 s). A failure is logged and never retried.
   */
  private send(
    userId: string,
    kind: string,
    to: string,
    build: () => Email,
  ): Promise<void> {
    this.mailQueue = this.mailQueue.then(async () => {
      try {
        await this.mail.sendMail({
          to,
          ...build(),
          tag: `user=${userId} purpose=${kind}`,
        });
      } catch (error) {
        this.logger.error(
          `notice email failed user=${userId} purpose=${kind}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    });
    return Promise.resolve();
  }
}

const PERSON_SELECT = {
  id: true,
  name: true,
  email: true,
  isActive: true,
  roles: { select: { role: true, system: true } },
} satisfies Prisma.UserSelect;

type Person = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;

/** Each system once, sorted. */
export function systemsOf(roles: { system: SystemType }[]): SystemType[] {
  return [...new Set(roles.map((r) => r.system))].sort();
}
