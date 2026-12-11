import { offInSystems } from '../off-in-system';
import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountEventCategory,
  AccountEventType,
  Prisma,
  SystemType,
} from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import type { ReadScope } from '../user-scope';
import type { ActivityFilters } from './activity-query';
import { encodeEventCursor } from './event-cursor';
import { TYPE_CATEGORY } from './event-types';
import { GeoService } from './geo.service';
import { isLocalAddress } from './local-address';
import { NO_META, type RequestMeta } from './request-meta';

type Db = Prisma.TransactionClient | PrismaService;

/** One event to write (spec 0011, Data model). `category` follows from `type`. */
export type EventInput = {
  userId: string;
  /** Null or left out: nobody acted. The user's own id: the person did it. */
  actorId?: string | null;
  type: AccountEventType;
  reason?: string | null;
  /** The system the event belongs to; left out means account wide. */
  system?: SystemType | null;
  sessionId?: string | null;
  clientId?: string | null;
  field?: string | null;
  oldValue?: string | null;
  newValue?: string | null;
  attemptsLeft?: number | null;
  meta?: RequestMeta;
};

export type ActorKind = 'SELF' | 'ADMIN' | 'SYSTEM';

/** One event as the read routes answer it, narrowed per route (Field visibility). */
export type EventView = {
  id: string;
  category: AccountEventCategory;
  type: AccountEventType;
  reason: string | null;
  system: SystemType | null;
  sessionId: string | null;
  client?: string | null;
  field: string | null;
  oldValue: string | null;
  newValue: string | null;
  attemptsLeft: number | null;
  address: string | null;
  localNetwork: boolean;
  device: string | null;
  userAgent: string | null;
  country: string | null;
  network: string | null;
  createdAt: string;
  actor: { kind: ActorKind; id?: string; name?: string };
};

export type EventPage<T = EventView> = {
  data: T[];
  nextCursor: string | null;
};

export function actorKind(row: {
  userId: string;
  actorId: string | null;
}): ActorKind {
  if (row.actorId === null) return 'SYSTEM';
  return row.actorId === row.userId ? 'SELF' : 'ADMIN';
}

/** The columns every view reads, plus the actor's name for admin views. */
const VIEW_SELECT = {
  id: true,
  userId: true,
  actorId: true,
  category: true,
  type: true,
  reason: true,
  system: true,
  sessionId: true,
  clientId: true,
  field: true,
  oldValue: true,
  newValue: true,
  attemptsLeft: true,
  ip: true,
  device: true,
  userAgent: true,
  country: true,
  network: true,
  createdAt: true,
} satisfies Prisma.AccountEventSelect;

export type EventRow = Prisma.AccountEventGetPayload<{
  select: typeof VIEW_SELECT;
}>;

/** The person's own view (AC-11): every field of their own data, the actor only as a kind. */
export function ownView(row: EventRow): EventView {
  return {
    id: row.id,
    category: row.category,
    type: row.type,
    reason: row.reason,
    system: row.system,
    sessionId: row.sessionId,
    client: row.clientId,
    field: row.field,
    oldValue: row.oldValue,
    newValue: row.newValue,
    attemptsLeft: row.attemptsLeft,
    address: row.ip,
    localNetwork: isLocalAddress(row.ip),
    device: row.device,
    userAgent: row.userAgent,
    country: row.country,
    network: row.network,
    createdAt: row.createdAt.toISOString(),
    actor: { kind: actorKind(row) },
  };
}

/**
 * The one writer of `account_events` (spec 0011). Every write runs inside the transaction of the
 * action it records (AC-7), so callers pass their `tx`.
 */
@Injectable()
export class AccountEventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly geo: GeoService,
  ) {}

  /** The row to insert for an input. */
  rowOf(input: EventInput): Prisma.AccountEventCreateManyInput {
    const meta = input.meta ?? NO_META;
    return {
      userId: input.userId,
      actorId: input.actorId ?? null,
      category: TYPE_CATEGORY[input.type],
      type: input.type,
      reason: input.reason ?? null,
      system: input.system ?? null,
      sessionId: input.sessionId ?? null,
      clientId: input.clientId ?? null,
      field: input.field ?? null,
      oldValue: input.oldValue ?? null,
      newValue: input.newValue ?? null,
      attemptsLeft: input.attemptsLeft ?? null,
      ip: meta.ip,
      device: meta.device,
      userAgent: meta.userAgent,
      // AC-17: looked up once, at write time
      ...this.geo.lookup(meta.ip),
    };
  }

  async record(db: Db, input: EventInput): Promise<void> {
    await db.accountEvent.create({ data: this.rowOf(input) });
  }

  async recordMany(db: Db, inputs: EventInput[]): Promise<void> {
    if (inputs.length === 0) return;
    await db.accountEvent.createMany({
      data: inputs.map((input) => this.rowOf(input)),
    });
  }

  /** `GET /auth/profile/activity` (AC-11): the caller's own events from every system. */
  async listOwn(userId: string, filters: ActivityFilters): Promise<EventPage> {
    const rows = await this.prisma.accountEvent.findMany({
      where: {
        userId,
        ...(filters.categories ? { category: { in: filters.categories } } : {}),
        ...keysetWhere(filters),
      },
      select: VIEW_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filters.limit + 1,
    });
    return pageOf(rows, filters.limit, ownView);
  }

  /**
   * `GET /auth/users/:id/activity` (AC-12): 404 unless the person holds a role in `aud` now; then
   * their events tagged with `aud` or account wide (null). Never another system's.
   */
  async listForUser(
    userId: string,
    scope: Pick<ReadScope, 'systems'>,
    filters: ActivityFilters,
  ): Promise<EventPage> {
    const systems = scope.systems;
    // Spec 0013, AC-17: with no system (a suite admin) any existing person, every event. Suite
    // spec 0017, AC-19: otherwise a role in one of the systems, and not deleted.
    const member =
      systems === null
        ? await this.prisma.user.findUnique({
            where: { id: userId },
            select: { id: true },
          })
        : await this.prisma.userRoleAssignment.findFirst({
            where: {
              userId,
              system: { in: systems },
              user: { deletedAt: null },
            },
            select: { id: true },
          });
    // Who does what: a person taken off one of these systems stays readable by its admin
    const offIn =
      !member && systems !== null
        ? await offInSystems(this.prisma, systems, [userId])
        : null;
    if (!member && !offIn?.has(userId)) {
      throw new NotFoundException('User not found');
    }
    const rows = await this.prisma.accountEvent.findMany({
      where: {
        userId,
        ...(systems === null
          ? {}
          : { OR: [{ system: { in: systems } }, { system: null }] }),
        ...filterWhere(filters),
      },
      select: ADMIN_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filters.limit + 1,
    });
    return pageOf(rows, filters.limit, (row) => adminView(row, systems));
  }

  /**
   * `GET /auth/activity` (AC-13): events tagged with `aud` for anyone, current or former member,
   * plus account wide events of people who hold a role in `aud` now. The two branches are read
   * apart (each ordered and cut to `limit + 1`), then merged and cut, so each uses its index.
   * A `userId` outside the scope simply finds nothing.
   */
  async feed(
    aud: SystemType | null,
    filters: ActivityFilters,
  ): Promise<EventPage<EventView & { user: FeedUser }>> {
    const shared = filterWhere(filters);
    const person: Prisma.AccountEventWhereInput[] = [];
    if (filters.userId) person.push({ userId: filters.userId });
    if (filters.q) {
      person.push({
        user: {
          OR: [
            { name: { contains: filters.q, mode: 'insensitive' } },
            { email: { contains: filters.q, mode: 'insensitive' } },
          ],
        },
      });
    }
    if (filters.address) person.push({ ip: filters.address });
    const branch = (scope: Prisma.AccountEventWhereInput) =>
      this.prisma.accountEvent.findMany({
        where: { AND: [scope, shared, ...person] },
        select: FEED_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: filters.limit + 1,
      });
    // Spec 0013, AC-20: a suite admin reads every person's events, former members included
    if (aud === null) {
      const rows = await branch({});
      return pageOf(rows, filters.limit, (row) => ({
        ...adminView(row, null),
        user: { id: row.user.id, name: row.user.name, email: row.user.email },
      }));
    }
    const [tagged, accountWide] = await Promise.all([
      branch({ system: aud }),
      branch({
        system: null,
        user: { deletedAt: null, roles: { some: { system: aud } } },
      }),
    ]);
    const merged = [...tagged, ...accountWide].sort(newestFirst);
    return pageOf(merged, filters.limit, (row) => ({
      ...adminView(row, aud),
      user: { id: row.user.id, name: row.user.name, email: row.user.email },
    }));
  }
}

export type FeedUser = { id: string; name: string; email: string };

const ADMIN_SELECT = {
  ...VIEW_SELECT,
  actor: { select: { id: true, name: true } },
} satisfies Prisma.AccountEventSelect;

const FEED_SELECT = {
  ...ADMIN_SELECT,
  user: { select: { id: true, name: true, email: true } },
} satisfies Prisma.AccountEventSelect;

type AdminRow = Prisma.AccountEventGetPayload<{ select: typeof ADMIN_SELECT }>;

/**
 * An admin's view (Field visibility): the actor with id and name, the login client only on rows
 * tagged with the admin's own system.
 */
export function adminView(
  row: AdminRow,
  aud: SystemType | readonly SystemType[] | null,
): EventView {
  const view = ownView(row);
  const kind = actorKind(row);
  const own =
    aud === null ||
    (row.system !== null &&
      (typeof aud === 'string'
        ? row.system === aud
        : aud.includes(row.system)));
  return {
    ...view,
    // A suite admin (`aud` null) sees every row's client; an admin, rows of their systems
    client: own ? row.clientId : null,
    actor:
      kind === 'SYSTEM' || !row.actor
        ? { kind }
        : { kind, id: row.actor.id, name: row.actor.name },
  };
}

/** Category, type and dates, plus the cursor: what every admin read filters on. */
function filterWhere(filters: ActivityFilters): Prisma.AccountEventWhereInput {
  return {
    AND: [
      filters.categories ? { category: { in: filters.categories } } : {},
      filters.types ? { type: { in: filters.types } } : {},
      keysetWhere(filters),
    ],
  };
}

/** `(created_at desc, id desc)`, the order every read pages in. */
export function newestFirst(
  a: { createdAt: Date; id: string },
  b: { createdAt: Date; id: string },
): number {
  const byTime = b.createdAt.getTime() - a.createdAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** `(created_at, id) < cursor`, and the date bounds, as a Prisma filter. */
export function keysetWhere(
  filters: Pick<ActivityFilters, 'cursor' | 'from' | 'before'>,
): Prisma.AccountEventWhereInput {
  const and: Prisma.AccountEventWhereInput[] = [];
  if (filters.cursor) {
    const { createdAt, id } = filters.cursor;
    and.push({
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
    });
  }
  if (filters.from) and.push({ createdAt: { gte: filters.from } });
  if (filters.before) and.push({ createdAt: { lt: filters.before } });
  return and.length > 0 ? { AND: and } : {};
}

/** Cuts the `limit + 1` rows to a page; the extra row only sets `nextCursor`. */
export function pageOf<R extends { createdAt: Date; id: string }, V>(
  rows: R[],
  limit: number,
  view: (row: R) => V,
): EventPage<V> {
  const page = rows.slice(0, limit);
  return {
    data: page.map(view),
    nextCursor:
      rows.length > limit ? encodeEventCursor(page[page.length - 1]) : null,
  };
}
