import { AccountEventType, Prisma, SessionEndReason } from '@prisma/client';
import { AccountEventsService } from '../../src/auth/events/account-events.service';
import type { GeoService } from '../../src/auth/events/geo.service';
import type { PrismaService } from '../../src/shared/prisma.service';
import { SessionService } from '../../src/auth/sessions/session.service';
import type { SessionSettings } from '../../src/auth/sessions/session-config';

// VRMS spec 0032, AC-19a: seed people who left the roster. Their fixed ids are listed here (never
// a pattern), and each one leaves the way a portal delete does (`deleteUser` in auth.service.ts):
// soft deleted, a DELETED account event, every live session ended. The users trigger writes the
// directory_changes row, so every system hears of it on its next sync, and the erasure sweep
// erases them after the grace period like any deleted account.

const seedId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Bulk mechanics 4211 to 4260, `vrms.chief4@` (1204) and `vrms.chief5@` (1205). */
export const RETIRED_SEED_IDS: readonly string[] = [
  ...Array.from({ length: 50 }, (_, i) => seedId(4211 + i)),
  seedId(1204),
  seedId(1205),
];

const RETIRED_REASON = 'Left the seed roster (VRMS spec 0032)';

/**
 * Deletes the retired seed people still present, inside the caller's transaction. A person
 * already deleted is left as is, so a rerun changes nothing. Returns how many were deleted.
 */
export async function retireSeedPeople(
  tx: Prisma.TransactionClient,
  now: Date,
): Promise<number> {
  // The real writers: the event writer needs no geo lookup here (no address), and ending a
  // session reads no session settings
  const events = new AccountEventsService(
    tx as unknown as PrismaService,
    {
      lookup: () => ({ country: null, network: null, asn: null }),
    } as unknown as GeoService,
  );
  const sessions = new SessionService(
    tx as unknown as PrismaService,
    {} as SessionSettings,
    events,
  );

  const present = await tx.user.findMany({
    where: { id: { in: [...RETIRED_SEED_IDS] }, deletedAt: null },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const { id } of present) {
    await tx.user.update({
      where: { id },
      data: { deletedAt: now, isActive: false, lockedAt: null },
    });
    await events.record(tx, {
      userId: id,
      actorId: null,
      type: AccountEventType.DELETED,
      reason: RETIRED_REASON,
    });
    await sessions.endAllForUser(tx, id, SessionEndReason.DELETED);
  }
  return present.length;
}
