import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  AccountEventType,
  Prisma,
  SessionEndReason,
  SystemType,
  TemporaryGrantEnd,
} from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { AccountEventsService } from '../events/account-events.service';
import type { RequestMeta } from '../events/request-meta';
import { SessionService } from '../sessions/session.service';
import { reportJobFailure } from '../../monitoring/job-failure';

type Tx = Prisma.TransactionClient;

/** The minute sweep's lock key (the hourly sweep holds 3_003_001, catalog sync 4_004_001). */
const GRANT_SWEEP_LOCK_KEY = 3_003_013;
const SWEEP_BATCH = 100;

/**
 * Temporary access is gone: nobody can start a grant any more (system admins add people instead).
 * What stays ends the grants already in the table: the minute sweep ends every grant still live,
 * so one that was live at deploy ends within a minute, and removing a suite admin ends theirs.
 * The table and `user_roles.temporary_grant_id` stay until a later migration drops them.
 */
@Injectable()
export class TemporaryGrantsService {
  private readonly logger = new Logger('TemporaryGrants');

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: AccountEventsService,
    private readonly sessions: SessionService,
  ) {}

  /**
   * Ends one grant inside the caller's transaction: locks it, and when it is still live deletes
   * its role row, stamps the end, writes `TEMP_ACCESS_ENDED` and ends the holder's sessions that
   * opened the system. Answers the grant when it ended it, null when it was already ended.
   */
  async endInTx(
    tx: Tx,
    grantId: string,
    reason: TemporaryGrantEnd,
    endedById: string | null,
    meta?: RequestMeta,
  ): Promise<{ userId: string; system: SystemType; role: string } | null> {
    const [locked] = await tx.$queryRaw<
      {
        user_id: string;
        system: SystemType;
        role: string;
        ended_at: Date | null;
      }[]
    >`
      SELECT user_id, system, role, ended_at FROM temporary_grants
      WHERE id = ${grantId}::uuid FOR UPDATE`;
    if (!locked || locked.ended_at !== null) return null;

    await tx.userRoleAssignment.deleteMany({
      where: { temporaryGrantId: grantId },
    });
    await tx.temporaryGrant.update({
      where: { id: grantId },
      data: { endedAt: new Date(), endReason: reason, endedById },
    });
    await this.events.record(tx, {
      userId: locked.user_id,
      actorId: endedById,
      type: AccountEventType.TEMP_ACCESS_ENDED,
      system: locked.system,
      newValue: reason,
      meta,
    });
    const sessionsEnded = await this.sessions.endAllForUser(
      tx,
      locked.user_id,
      SessionEndReason.TEMP_ACCESS_ENDED,
      {
        audience: locked.system,
        system: locked.system,
        endedById: endedById ?? undefined,
        ip: meta?.ip,
      },
    );
    this.logger.log(
      `temporary access ended grant=${grantId} user=${locked.user_id} system=${locked.system} reason=${reason} sessions=${sessionsEnded}`,
    );
    return {
      userId: locked.user_id,
      system: locked.system,
      role: locked.role,
    };
  }

  /** Ends every live grant of one person (AC-2: a suite admin removed). */
  async endAllInTx(
    tx: Tx,
    userId: string,
    reason: TemporaryGrantEnd,
    endedById: string | null,
    meta?: RequestMeta,
  ): Promise<number> {
    const live = await tx.temporaryGrant.findMany({
      where: { userId, endedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    let ended = 0;
    for (const grant of live) {
      if (await this.endInTx(tx, grant.id, reason, endedById, meta)) ended++;
    }
    return ended;
  }

  /** Every minute, end every grant still live. One replica at a time. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'temporary-grant-sweep' })
  async runSweep(): Promise<void> {
    try {
      const ended = await this.sweep();
      if (ended && ended > 0) {
        this.logger.log(`temporary access sweep ended=${ended}`);
      }
    } catch (error) {
      this.logger.error(
        `temporary access sweep failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      reportJobFailure('temporary-grant-sweep', error);
    }
  }

  /**
   * Ends every live grant, run out or not (`EXPIRED`). Answers how many it ended, or null when
   * another replica holds the lock.
   */
  async sweep(): Promise<number | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(${GRANT_SWEEP_LOCK_KEY}) AS locked`;
        if (!lock?.locked) return null;
        const live = await tx.temporaryGrant.findMany({
          where: { endedAt: null },
          select: { id: true },
          orderBy: { expiresAt: 'asc' },
          take: SWEEP_BATCH,
        });
        let ended = 0;
        for (const grant of live) {
          if (
            await this.endInTx(tx, grant.id, TemporaryGrantEnd.EXPIRED, null)
          ) {
            ended++;
          }
        }
        return ended;
      },
      { timeout: 30_000 },
    );
  }
}
