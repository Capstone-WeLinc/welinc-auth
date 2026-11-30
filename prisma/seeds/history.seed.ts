import { createHash, randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';

import { RETIRED_SEED_IDS } from './retired.seed';
import { seedCustomRoleHistory, seedCustomRoleIds } from './custom-roles.seed';
import { historySeedIds, planHistory, type HistoryInput } from './history.plan';
import type { ManifestPerson } from './manifest';

// VRMS spec 0032, AC-22: auth's seeded history is replaced on every reseed without touching
// anything real. In one transaction: the append only triggers go off by name (never ALL), only
// rows whose ids are in the seed id space are deleted, the triggers go back on, and the new rows
// are written. Rows of real people and real actions have random ids and stay.

/** The append only triggers the reset switches off, by table. */
const APPEND_ONLY = [
  ['account_events', 'account_events_append_only'],
  ['role_events', 'role_events_append_only'],
  ['permission_changes', 'permission_changes_append_only'],
] as const;

// 22 columns a row: 1,400 rows stay under Postgres's 32,767 bind limit, so Prisma never splits a
// batch into parallel queries on the one transaction connection
const CHUNK = 1_400;

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

async function deleteIds(
  tx: Prisma.TransactionClient,
  table: string,
  ids: string[],
): Promise<number> {
  let deleted = 0;
  for (const part of chunks(ids, 20_000)) {
    deleted += await tx.$executeRawUnsafe(
      `DELETE FROM "${table}" WHERE "id" = ANY($1::uuid[])`,
      part,
    );
  }
  return deleted;
}

export type HistoryCounts = {
  cleared: number;
  events: number;
  sessions: number;
  deletionRequests: number;
  grants: number;
  roleEvents: number;
  permissionChanges: number;
  skipped: string[];
};

export async function seedAuthHistory(
  tx: Prisma.TransactionClient,
  input: Omit<HistoryInput, 'lockedAt' | 'clients'> & {
    allPeople: ManifestPerson[];
  },
): Promise<HistoryCounts> {
  // ---- the reset: every id the seed may ever have used, for everyone it ever seeded
  const personIds = [
    ...new Set([...input.allPeople.map((p) => p.id), ...RETIRED_SEED_IDS]),
  ];
  const ids = historySeedIds(personIds);
  const roleIds = await seedCustomRoleIds(tx);

  for (const [table, trigger] of APPEND_ONLY) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`,
    );
  }
  let cleared = 0;
  // A live grant's role row goes before its grant (the key is Restrict)
  cleared += await tx.userRoleAssignment
    .deleteMany({ where: { temporaryGrantId: { in: ids.grants } } })
    .then((r) => r.count);
  cleared += await deleteIds(tx, 'user_roles', ids.grantRoles);
  cleared += await deleteIds(tx, 'temporary_grants', ids.grants);
  cleared += await deleteIds(tx, 'refresh_tokens', ids.refreshTokens);
  cleared += await deleteIds(tx, 'sessions', ids.sessions);
  cleared += await deleteIds(
    tx,
    'account_deletion_requests',
    ids.deletionRequests,
  );
  cleared += await deleteIds(tx, 'account_events', ids.events);
  cleared += await deleteIds(tx, 'role_events', roleIds.roleEvents);
  cleared += await deleteIds(
    tx,
    'permission_changes',
    roleIds.permissionChanges,
  );
  for (const [table, trigger] of APPEND_ONLY) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`,
    );
  }

  // ---- the new rows
  const locked = await tx.user.findMany({
    where: {
      id: {
        in: input.people.filter((p) => p.state === 'locked').map((p) => p.id),
      },
      lockedAt: { not: null },
    },
    select: { id: true, lockedAt: true },
  });
  const clients = await tx.oAuthClient.findMany({
    where: { isActive: true },
    select: { id: true },
  });
  const plan = planHistory({
    ...input,
    lockedAt: new Map(locked.map((u) => [u.id, u.lockedAt as Date])),
    clients: new Set(clients.map((c) => c.id)),
  });
  const skipped = [...plan.skipped];

  // One pending request per person (a partial unique index): a real one wins
  const pendingNow = await tx.accountDeletionRequest.findMany({
    where: {
      status: 'PENDING',
      userId: { in: plan.deletionRequests.map((r) => r.userId) },
    },
    select: { userId: true },
  });
  const hasPending = new Set(pendingNow.map((r) => r.userId));
  const requests = plan.deletionRequests.filter((r) => {
    if (r.status !== 'PENDING' || !hasPending.has(r.userId)) return true;
    skipped.push(
      `pending deletion request for ${r.userId}: they already have one`,
    );
    return false;
  });
  // One live grant per person and system: a real live grant wins
  const liveGrants = await tx.temporaryGrant.findMany({
    where: { endedAt: null },
    select: { userId: true, system: true },
  });
  const liveKey = new Set(liveGrants.map((g) => `${g.userId}:${g.system}`));
  const grants = plan.grants.filter((g) => {
    if (g.endedAt || !liveKey.has(`${g.userId}:${g.system}`)) return true;
    skipped.push(`live ${g.system} grant: the suite admin already holds one`);
    return false;
  });
  const grantIds = new Set(grants.map((g) => g.id));

  await tx.accountDeletionRequest.createMany({ data: requests });
  await tx.temporaryGrant.createMany({ data: grants });
  await tx.userRoleAssignment.createMany({
    data: plan.grantRoles.filter((r) =>
      grantIds.has(r.temporaryGrantId as string),
    ),
  });
  await tx.session.createMany({ data: plan.sessions });
  // AC-21: the hash of 32 fresh random bytes that are never kept, so no token can be redeemed
  await tx.refreshToken.createMany({
    data: plan.refreshTokens.map((t) => ({
      ...t,
      tokenHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
    })),
  });
  for (const part of chunks(plan.events)) {
    await tx.accountEvent.createMany({ data: part });
  }

  const suiteAdmin = input.people.find((p) => p.suiteAdmin === true);
  const roles = suiteAdmin
    ? await seedCustomRoleHistory(tx, input.now, suiteAdmin)
    : { roleEvents: 0, permissionChanges: 0 };
  if (!suiteAdmin)
    skipped.push('custom role history: no suite admin in this seed');

  // AC-20: last_signed_in_at is each seed person's newest sign in, seeded or real. Raw SQL so
  // updated_at stays put, as markSignedIn does.
  await tx.$executeRaw`UPDATE "users" u SET "last_signed_in_at" = s.newest
    FROM (
      SELECT "user_id", max("created_at") AS newest FROM "account_events"
      WHERE "type" = 'SIGNED_IN' AND "user_id" = ANY(${input.people.map((p) => p.id)}::uuid[])
      GROUP BY "user_id"
    ) s
    WHERE u."id" = s."user_id"`;

  return {
    cleared,
    events: plan.events.length,
    sessions: plan.sessions.length,
    deletionRequests: requests.length,
    grants: grants.length,
    ...roles,
    skipped,
  };
}
