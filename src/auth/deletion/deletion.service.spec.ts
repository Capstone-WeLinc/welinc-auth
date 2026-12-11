import { describe, it, expect, jest } from '@jest/globals';
import { AccountEventType, SessionEndReason, SystemType } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../shared/prisma.service';
import type { MailService } from '../../shared/mail.service';
import type { AccountEventsService } from '../events/account-events.service';
import type { PasswordCheckService } from '../reauth/password-check.service';
import type { SessionService } from '../sessions/session.service';
import { FakeCatalogService } from '../testing/catalog.fake';
import { fakeAdminAlerts, fakeAdminStanding } from '../testing/admin.fake';
import { DeletionService } from './deletion.service';

// The person deletes their own account at once, with their password (no approval, no undo)

const caller = {
  sub: 'user-1',
  sid: 'sid-1',
  meta: {
    ip: '203.0.113.7',
    device: 'Chrome on Windows',
    userAgent: 'Mozilla/5.0',
  },
};

function build(opts: { suiteAdmin?: boolean; wrongPassword?: boolean } = {}) {
  const updates: unknown[] = [];
  const events: { type: AccountEventType; actorId: string | null }[] = [];
  const person = {
    id: 'user-1',
    name: 'Pedro',
    email: 'pedro@welinc.com',
    isActive: true,
    roles: [{ role: 'MECHANIC', system: SystemType.VRMS }],
  };
  const tx = {
    $queryRaw: jest.fn(() => Promise.resolve([])),
    user: {
      findFirst: jest.fn(() => Promise.resolve(person)),
      update: jest.fn((args: unknown) => {
        updates.push(args);
        return Promise.resolve({});
      }),
      count: jest.fn(() => Promise.resolve(1)),
    },
    systemRole: { findMany: jest.fn(() => Promise.resolve([])) },
    accountDeletionRequest: {
      updateMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
  };
  const prisma = {
    ...tx,
    user: { ...tx.user, findMany: jest.fn(() => Promise.resolve([])) },
    $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as PrismaService;
  const endAllForUser = jest.fn<(...args: unknown[]) => Promise<number>>(() =>
    Promise.resolve(1),
  );
  const passwords = {
    verifyOwnPassword: jest.fn(() =>
      opts.wrongPassword
        ? Promise.reject(new Error('WRONG_PASSWORD'))
        : Promise.resolve(),
    ),
    consumeReauthToken: jest.fn(() => Promise.resolve()),
  };
  const service = new DeletionService(
    prisma,
    {
      record: jest.fn(
        (
          _tx: unknown,
          e: { type: AccountEventType; actorId: string | null },
        ) => {
          events.push(e);
          return Promise.resolve();
        },
      ),
    } as unknown as AccountEventsService,
    new FakeCatalogService(),
    { endAllForUser } as unknown as SessionService,
    passwords as unknown as PasswordCheckService,
    { sendMail: jest.fn(() => Promise.resolve()) } as unknown as MailService,
    { get: () => 30 } as unknown as ConfigService<never, true>,
    fakeAdminStanding(
      opts.suiteAdmin ? { 'user-1': { suiteAdmin: true, adminOf: [] } } : {},
    ),
    fakeAdminAlerts(),
  );
  return { service, updates, events, endAllForUser, passwords };
}

describe('DeletionService.deleteOwnAccount', () => {
  it('deletes at once: soft delete, DELETED by the person, every session ended', async () => {
    const { service, updates, events, endAllForUser } = build();
    const result = await service.deleteOwnAccount(caller, 'secret123');
    expect(result.deletedAt).toEqual(expect.any(String));
    expect(updates[0]).toMatchObject({
      where: { id: 'user-1' },
      data: { isActive: false, deletedAt: expect.any(Date) },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: AccountEventType.DELETED,
        actorId: 'user-1',
      }),
    ]);
    expect(endAllForUser).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      SessionEndReason.DELETED,
      expect.anything(),
    );
  });

  it('refuses a suite admin before the password is checked', async () => {
    const { service, passwords, updates } = build({ suiteAdmin: true });
    await expect(
      service.deleteOwnAccount(caller, 'secret123'),
    ).rejects.toMatchObject({
      response: { code: 'IS_SUITE_ADMIN' },
    });
    expect(passwords.verifyOwnPassword).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('changes nothing on a wrong password', async () => {
    const { service, updates } = build({ wrongPassword: true });
    await expect(service.deleteOwnAccount(caller, 'nope')).rejects.toThrow(
      'WRONG_PASSWORD',
    );
    expect(updates).toEqual([]);
  });

  it('asks for a password', async () => {
    const { service } = build();
    await expect(service.deleteOwnAccount(caller, '')).rejects.toMatchObject({
      response: { code: 'VALIDATION_FAILED' },
    });
  });
});
