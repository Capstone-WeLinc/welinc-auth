import { portalHostOf } from '../../shared/portal-host';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SystemType } from '@prisma/client';
import type { Env } from '../../config/env';
import { MailService } from '../../shared/mail.service';
import { PrismaService } from '../../shared/prisma.service';
import { CatalogService } from '../roles/catalog.service';
import {
  adminAlertEmail,
  type AdminAlertKind,
  type AlertLine,
  type AlertSystems,
} from './admin-alert-emails';

/** One change to alert about (spec 0013, AC-13). */
export type AdminAlert = {
  kind: AdminAlertKind;
  /** The person the change is about; null for a matrix edit (AC-27), which is about a system. */
  targetId: string | null;
  /**
   * Whose admins get it: the systems concerned (one system for a change in that system only).
   * Left out, the person's systems at send time.
   */
  systems?: AlertSystems;
  /** For role lines: the system whose admin role was added or removed. */
  roleSystem?: SystemType;
  /** A role other than the admin role (a suite admin's grant), by code. */
  role?: string;
  /** The person the line is about gets it too, even when no longer an admin (AC-13). */
  notifyTarget?: boolean;
  /** The target counts as an admin account even if they no longer hold an admin role. */
  adminTarget?: boolean;
  reason?: string | null;
  /** `PERMISSIONS_CHANGED`: how many cells the save changed. */
  cells?: number;
};

type Recipient = {
  id: string;
  name: string;
  email: string;
  suite: boolean;
  adminOf: Set<SystemType>;
  /** The actor, or a removed suite admin told about their own removal: every line of the save. */
  everyLine?: boolean;
};

/** Lines that make their target an admin account for the save, whatever they hold after it. */
const ADMIN_LEVEL_KINDS: ReadonlySet<AdminAlertKind> = new Set([
  'ADMIN_ROLE_ADDED',
  'ADMIN_ROLE_REMOVED',
  'SUITE_ADMIN_ADDED',
  'SUITE_ADMIN_REMOVED',
  'ADMIN_RECOVERY',
]);

/** About suite admin standing itself: suite admins only, never the person's system admins. */
const SUITE_ONLY_KINDS: ReadonlySet<AdminAlertKind> = new Set([
  'SUITE_ADMIN_ADDED',
  'SUITE_ADMIN_REMOVED',
  'ADMIN_RECOVERY',
]);

/**
 * AC-13 "the actor too, so they have a record": the actor (active, not deleted) gets every line of
 * their save, even when the rule would not reach them (a suite admin acting on a non admin).
 */
const ACTOR_GETS_COPY = true;

/** One line's audience: the systems whose admins get it, and whether suite admins do. */
type Audience = { systems: Set<SystemType>; suite: boolean };

/**
 * Spec 0013, AC-13, under the admin model where system admins run their own people: alert emails
 * after commit. A line about a person goes to the active admins of that person's systems (or of
 * the systems the line names), the actor included; suite admins get it only when the person is an
 * admin account (an admin role anywhere, a suite admin, or an admin level line about them in the
 * same save). A line about no person (a matrix edit) goes to that system's admins and every
 * suite admin. One email per recipient per save, deduplicated. Never throws: a failed lookup or
 * email is logged and the save stands.
 */
@Injectable()
export class AdminAlertsService {
  private readonly logger = new Logger(AdminAlertsService.name);
  private mailQueue: Promise<void> = Promise.resolve();
  /** Named in plain text, never linked (suite spec 0009, AC-34). */
  private readonly portalHost: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: CatalogService,
    private readonly mail: MailService,
    config: ConfigService<Env, true>,
  ) {
    this.portalHost = portalHostOf(config.get('PORTAL_URL', { infer: true }));
  }

  /** Call after the commit, with every change of one save. */
  async send(actorId: string | null, alerts: AdminAlert[]): Promise<void> {
    if (alerts.length === 0) return;
    try {
      await this.deliver(actorId, alerts, new Date());
    } catch (error) {
      this.logger.error(
        `admin alert failed actor=${actorId ?? '-'}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  private async deliver(
    actorId: string | null,
    alerts: AdminAlert[],
    at: Date,
  ): Promise<void> {
    const systems = await this.catalog.systems();
    const systemName = new Map(systems.map((s) => [s.code, s.name]));
    const adminRole = new Map(
      systems.flatMap((s) =>
        s.roles.filter((r) => r.isSystemAdmin).map((r) => [s.code, r] as const),
      ),
    );
    const roleName = (system: SystemType, code: string) =>
      systems.find((s) => s.code === system)?.roles.find((r) => r.code === code)
        ?.name ?? code;

    const targetIds = [
      ...new Set(
        alerts.flatMap((a) => (a.targetId === null ? [] : [a.targetId])),
      ),
    ];
    const people = await this.prisma.user.findMany({
      where: { id: { in: [...targetIds, ...(actorId ? [actorId] : [])] } },
      select: {
        id: true,
        name: true,
        email: true,
        isActive: true,
        deletedAt: true,
        suiteAdmin: { select: { userId: true } },
        roles: { select: { role: true, system: true } },
      },
    });
    const byId = new Map(people.map((p) => [p.id, p]));
    const adminTargets = new Set(
      targetIds.filter((id) => {
        const person = byId.get(id);
        return (
          person?.suiteAdmin != null ||
          person?.roles.some(
            (r) => adminRole.get(r.system)?.code === r.role,
          ) === true ||
          alerts.some(
            (a) =>
              a.targetId === id &&
              (a.adminTarget === true || ADMIN_LEVEL_KINDS.has(a.kind)),
          )
        );
      }),
    );
    const audienceOf = (alert: AdminAlert): Audience => {
      const target = alert.targetId ? byId.get(alert.targetId) : undefined;
      const list =
        alert.systems === 'ALL'
          ? Object.values(SystemType)
          : (alert.systems ??
            (SUITE_ONLY_KINDS.has(alert.kind)
              ? []
              : (target?.roles.map((r) => r.system) ?? [])));
      return {
        systems: new Set(list),
        suite: alert.targetId === null || adminTargets.has(alert.targetId),
      };
    };

    const lines = alerts.map((alert) => {
      const target = alert.targetId ? byId.get(alert.targetId) : undefined;
      const line: AlertLine = {
        kind: alert.kind,
        targetName: target?.name || 'Deleted user',
        targetEmail: target?.email ?? '',
        systemName: alert.roleSystem
          ? (systemName.get(alert.roleSystem) ?? alert.roleSystem)
          : null,
        roleName: !alert.roleSystem
          ? null
          : alert.role
            ? roleName(alert.roleSystem, alert.role)
            : (adminRole.get(alert.roleSystem)?.name ?? null),
        at,
        reason: alert.reason ?? null,
        cells: alert.cells,
      };
      return { alert, line, audience: audienceOf(alert) };
    });

    const recipients = await this.recipients(
      lines.map((l) => l.audience),
      adminRole,
    );
    // AC-13: a removed suite admin also hears about their own removal
    for (const alert of alerts) {
      if (!alert.notifyTarget || alert.targetId === null) continue;
      if (recipients.some((r) => r.id === alert.targetId)) continue;
      const target = byId.get(alert.targetId);
      if (!target) continue;
      recipients.push({
        id: target.id,
        name: target.name,
        email: target.email,
        suite: false,
        adminOf: new Set(),
        everyLine: true,
      });
    }
    const actor = actorId ? byId.get(actorId) : undefined;
    const actorRecipient = recipients.find((r) => r.id === actorId);
    if (ACTOR_GETS_COPY && actorRecipient) {
      actorRecipient.everyLine = true;
    } else if (ACTOR_GETS_COPY && actor?.isActive && actor.deletedAt === null) {
      recipients.push({
        id: actor.id,
        name: actor.name,
        email: actor.email,
        suite: false,
        adminOf: new Set(),
        everyLine: true,
      });
    }
    const actorName = actorId
      ? byId.get(actorId)?.name || 'An admin'
      : 'WeLinc (automatic)';

    for (const recipient of recipients) {
      const mine = lines.filter(
        ({ audience }) =>
          recipient.everyLine === true ||
          (recipient.suite && audience.suite) ||
          [...audience.systems].some((s) => recipient.adminOf.has(s)),
      );
      if (mine.length === 0) continue;
      this.queue(recipient, () =>
        adminAlertEmail({
          recipientName: recipient.name,
          actorName,
          lines: mine.map((m) => m.line),
          portalHost: this.portalHost,
        }),
      );
    }
    for (const { alert } of lines) {
      this.logger.log(
        `admin alert actor=${actorId ?? '-'} user=${alert.targetId} kind=${alert.kind}`,
      );
    }
  }

  /** The active admins of every system concerned, plus suite admins when a line is for them, each once. */
  private async recipients(
    audiences: Audience[],
    adminRole: Map<SystemType, { code: string }>,
  ): Promise<Recipient[]> {
    const concerned = new Set<SystemType>();
    for (const audience of audiences) {
      for (const s of audience.systems) concerned.add(s);
    }
    const suite = audiences.some((a) => a.suite);
    if (!suite && concerned.size === 0) return [];
    const roleFilters = [...concerned].flatMap((system) => {
      const role = adminRole.get(system);
      return role ? [{ system, role: role.code }] : [];
    });

    const rows = await this.prisma.user.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        OR: [
          ...(suite ? [{ suiteAdmin: { isNot: null } }] : []),
          ...(roleFilters.length > 0
            ? [{ roles: { some: { OR: roleFilters } } }]
            : []),
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
        suiteAdmin: { select: { userId: true } },
        roles: { select: { role: true, system: true } },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      suite: row.suiteAdmin !== null,
      adminOf: new Set(
        row.roles
          .filter((r) => adminRole.get(r.system)?.code === r.role)
          .map((r) => r.system),
      ),
    }));
  }

  /** Waits for queued alert emails; a script calls it before it exits (AC-12). */
  flush(): Promise<void> {
    return this.mailQueue;
  }

  /** Mails go out one after another in the background (as deletion notices), never awaited. */
  private queue(
    recipient: Recipient,
    build: () => ReturnType<typeof adminAlertEmail>,
  ) {
    this.mailQueue = this.mailQueue.then(async () => {
      try {
        await this.mail.sendMail({
          to: recipient.email,
          ...build(),
          tag: `user=${recipient.id} purpose=ADMIN_ALERT`,
        });
      } catch (error) {
        this.logger.error(
          `admin alert email failed user=${recipient.id}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    });
  }
}
