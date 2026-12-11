import { Prisma, SystemType } from '@prisma/client';

type Db = { $queryRaw: Prisma.TransactionClient['$queryRaw'] };

/**
 * Who does what: the people a system admin took off their system ("off in my system only"),
 * by person: the systems among `systems` whose latest ROLE_CHANGED for that person is a
 * deactivation (`field = 'deactivated'`). They hold no role there, yet stay in that system
 * admin's People with "No access to <system>" and Reactivate. `userIds` narrows the read.
 */
export async function offInSystems(
  db: Db,
  systems: SystemType[],
  userIds?: string[],
): Promise<Map<string, SystemType[]>> {
  const off = new Map<string, SystemType[]>();
  if (systems.length === 0 || userIds?.length === 0) return off;
  const rows = await db.$queryRaw<
    { user_id: string; system: SystemType; field: string | null }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (e.user_id, e.system)
           e.user_id::text AS user_id, e.system::text AS system, e.field
      FROM account_events e
     WHERE e.type = 'ROLE_CHANGED'
       AND e.system::text IN (${Prisma.join(systems)})
       ${userIds ? Prisma.sql`AND e.user_id::text IN (${Prisma.join(userIds)})` : Prisma.empty}
     ORDER BY e.user_id, e.system, e.created_at DESC, e.id DESC`);
  for (const row of rows ?? []) {
    if (row.field !== 'deactivated') continue;
    off.set(row.user_id, [...(off.get(row.user_id) ?? []), row.system].sort());
  }
  return off;
}
