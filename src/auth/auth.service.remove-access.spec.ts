/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- the faked database is untyped on purpose */
import { describe, it, expect, jest } from '@jest/globals';
import { AccountEventType, SessionEndReason, SystemType } from '@prisma/client';
import { fakeConfig } from '../config/fake-config.setup';
import type { MailService } from '../shared/mail.service';
import type { PrismaService } from '../shared/prisma.service';
import { AuthService } from './auth.service';
import type { CodeService } from './codes/code.service';
import { AccountEventsService } from './events/account-events.service';
import type { PasswordCheckService } from './reauth/password-check.service';
import type { SessionService } from './sessions/session.service';
import { fakeAdminAlerts, fakeAdminStanding } from './testing/admin.fake';
import { FakeCatalogService } from './testing/catalog.fake';
import { noGeo } from './testing/geo.fake';
import type { TokenService } from './tokens/token.service';

// Who does what: a suite admin removes a person from every system in one step
// (`removeAllAccess`, POST /auth/admin/users/:id/remove-access).

const SUITE_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '22222222-2222-4222-8222-222222222222';

type Fn = jest.Mock<(...args: any[]) => any>;
const fn = (): Fn => jest.fn<(...args: any[]) => any>();

const suite = {
  id: SUITE_ID,
  email: 'suite.admin@welinc.com',
  system: null,
  sid: 'sid-suite',
  suite: true as const,
};

const VRMS_MECHANIC = { role: 'MECHANIC', system: SystemType.VRMS };
const BMS_ADMIN = { role: 'ADMIN', system: SystemType.BMS };

function build(opts: {
  person?: { isActive: boolean; roles: { role: string; system: SystemType }[] };
  othersAdmins?: number;
  suiteAdmins?: string[];
}) {
  const db = {
    user: { findFirst: fn(), count: fn() },
    userRoleAssignment: { deleteMany: fn() },
    accountEvent: { create: fn(), createMany: fn() },
    $queryRaw: fn(),
    $transaction: fn(),
  };
  db.$transaction.mockImplementation((arg: unknown) =>
    (arg as (tx: typeof db) => unknown)(db),
  );
  db.$queryRaw.mockResolvedValue([]);
  db.user.findFirst.mockResolvedValue(opts.person ?? null);
  db.user.count.mockResolvedValue(opts.othersAdmins ?? 1);
  const consumeReauthToken = fn();
  consumeReauthToken.mockImplementation(
    (_tx: unknown, token: string | undefined) =>
      token
        ? Promise.resolve()
        : Promise.reject(
            Object.assign(new Error('REAUTH_REQUIRED'), {
              code: 'REAUTH_REQUIRED',
            }),
          ),
  );
  const endAllForUser = fn();
  endAllForUser.mockResolvedValue(1);
  const alerts = fakeAdminAlerts();
  const service = new AuthService(
    db as unknown as PrismaService,
    {} as TokenService,
    {} as MailService,
    fakeConfig({}),
    { endAllForUser } as unknown as SessionService,
    new FakeCatalogService(),
    {} as CodeService,
    new AccountEventsService(db as unknown as PrismaService, noGeo),
    { consumeReauthToken } as unknown as PasswordCheckService,
    fakeAdminStanding({
      // The person's standing from their roles: the admin role makes an admin account
      [USER_ID]: {
        suiteAdmin: false,
        adminOf: (opts.person?.roles ?? [])
          .filter((r) => r.role === 'ADMIN')
          .map((r) => r.system),
      },
      ...Object.fromEntries(
        (opts.suiteAdmins ?? []).map((id) => [
          id,
          { suiteAdmin: true, adminOf: [] },
        ]),
      ),
    }),
    alerts,
  );
  return { service, db, consumeReauthToken, endAllForUser, alerts };
}

function events(db: ReturnType<typeof build>['db']) {
  return [
    ...db.accountEvent.create.mock.calls.map((c) => c[0].data),
    ...db.accountEvent.createMany.mock.calls.flatMap((c) => c[0].data),
  ];
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    const e = error as {
      code?: string;
      getResponse?: () => { code?: string };
    };
    return e.getResponse?.().code ?? e.code;
  }
}

describe('AuthService.removeAllAccess (who does what)', () => {
  it('removes every role, one ROLE_CHANGED per system, and ends every session', async () => {
    const { service, db, endAllForUser } = build({
      person: { isActive: true, roles: [VRMS_MECHANIC, BMS_ADMIN] },
    });

    const result = await service.removeAllAccess(USER_ID, suite, 'token');

    expect(result).toEqual({
      id: USER_ID,
      systems: [SystemType.BMS, SystemType.VRMS],
    });
    expect(db.userRoleAssignment.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
    });
    const changes = events(db);
    expect(changes).toHaveLength(2);
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: AccountEventType.ROLE_CHANGED,
          system: SystemType.BMS,
          oldValue: 'ADMIN@BMS',
          newValue: null,
          actorId: SUITE_ID,
        }),
        expect.objectContaining({
          type: AccountEventType.ROLE_CHANGED,
          system: SystemType.VRMS,
          oldValue: 'MECHANIC@VRMS',
          newValue: null,
        }),
      ]),
    );
    expect(endAllForUser).toHaveBeenCalledWith(
      db,
      USER_ID,
      SessionEndReason.ADMIN_ENDED,
      expect.objectContaining({ endedById: SUITE_ID }),
    );
  });

  it('alerts ACCESS_REMOVED per system, plus the admin role line', async () => {
    const { service, alerts } = build({
      person: { isActive: true, roles: [VRMS_MECHANIC, BMS_ADMIN] },
    });

    await service.removeAllAccess(USER_ID, suite, 'token');

    expect(alerts.sent[0][1]).toEqual([
      expect.objectContaining({
        kind: 'ADMIN_ROLE_REMOVED',
        targetId: USER_ID,
      }),
      {
        kind: 'ACCESS_REMOVED',
        targetId: USER_ID,
        systems: [SystemType.BMS],
        roleSystem: SystemType.BMS,
      },
      {
        kind: 'ACCESS_REMOVED',
        targetId: USER_ID,
        systems: [SystemType.VRMS],
        roleSystem: SystemType.VRMS,
      },
    ]);
  });

  it('always asks for the password again, and writes nothing without it', async () => {
    const { service, db, endAllForUser } = build({
      person: { isActive: true, roles: [VRMS_MECHANIC, BMS_ADMIN] },
    });

    expect(
      await codeOf(service.removeAllAccess(USER_ID, suite, undefined)),
    ).toBe('REAUTH_REQUIRED');
    expect(db.userRoleAssignment.deleteMany).not.toHaveBeenCalled();
    expect(endAllForUser).not.toHaveBeenCalled();
  });

  it('refuses the last active admin of a system with LAST_ADMIN', async () => {
    const { service, db } = build({
      person: { isActive: true, roles: [BMS_ADMIN] },
      othersAdmins: 0,
    });

    expect(await codeOf(service.removeAllAccess(USER_ID, suite, 'token'))).toBe(
      'LAST_ADMIN',
    );
    expect(db.userRoleAssignment.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses themselves (SELF_ROLE) and a suite admin (IS_SUITE_ADMIN)', async () => {
    const self = build({ person: { isActive: true, roles: [] } });
    expect(
      await codeOf(self.service.removeAllAccess(SUITE_ID, suite, 'token')),
    ).toBe('SELF_ROLE');

    const other = build({
      person: { isActive: true, roles: [] },
      suiteAdmins: [USER_ID],
    });
    expect(
      await codeOf(other.service.removeAllAccess(USER_ID, suite, 'token')),
    ).toBe('IS_SUITE_ADMIN');
  });

  it('answers 404 for an unknown or deleted person', async () => {
    const { service } = build({});
    await expect(
      service.removeAllAccess(USER_ID, suite, 'token'),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses an ordinary person (no admin role anywhere) with NOT_AN_ADMIN_ACCOUNT', async () => {
    const { service, db, consumeReauthToken } = build({
      person: { isActive: true, roles: [VRMS_MECHANIC] },
    });

    expect(await codeOf(service.removeAllAccess(USER_ID, suite, 'token'))).toBe(
      'NOT_AN_ADMIN_ACCOUNT',
    );
    expect(consumeReauthToken).not.toHaveBeenCalled();
    expect(db.userRoleAssignment.deleteMany).not.toHaveBeenCalled();
    expect(events(db)).toEqual([]);
  });
});
