import type { ConfigService } from '@nestjs/config';
import { SystemType } from '@prisma/client';
import type { Env } from '../../config/env';
import type { MailService } from '../../shared/mail.service';
import type { PrismaService } from '../../shared/prisma.service';
import type { CatalogService } from '../roles/catalog.service';
import { AdminAlertsService, type AdminAlert } from './admin-alerts.service';

// The admin model's recipient rule: a line about a person goes to the admins of that person's
// systems (or the systems the line names); suite admins only when the person is an admin account.

type Person = {
  id: string;
  name: string;
  email: string;
  isActive?: boolean;
  deletedAt?: Date | null;
  suite?: boolean;
  roles: { role: string; system: SystemType }[];
};

const ADMIN = 'ADMIN';
const SYSTEMS = [SystemType.VRMS, SystemType.VMMS, SystemType.BMS];

const catalog = {
  systems: () =>
    Promise.resolve(
      SYSTEMS.map((code) => ({
        code,
        name: code,
        description: '',
        maxRolesPerUser: null,
        roles: [
          { code: ADMIN, name: 'Admin', isSystemAdmin: true },
          { code: 'MECHANIC', name: 'Mechanic', isSystemAdmin: false },
        ],
      })),
    ),
} as unknown as CatalogService;

type RoleFilter = { system: SystemType; role: string };
type Where = {
  id?: { in: string[] };
  OR?: (
    { suiteAdmin: { isNot: null } } | { roles: { some: { OR: RoleFilter[] } } }
  )[];
};

function fakePrisma(people: Person[]): PrismaService {
  const row = (p: Person) => ({
    id: p.id,
    name: p.name,
    email: p.email,
    isActive: p.isActive !== false,
    deletedAt: p.deletedAt ?? null,
    suiteAdmin: p.suite ? { userId: p.id } : null,
    roles: p.roles,
  });
  return {
    user: {
      findMany: ({ where }: { where: Where }) => {
        if (where.id) {
          const ids = where.id.in;
          return Promise.resolve(
            people.filter((p) => ids.includes(p.id)).map(row),
          );
        }
        const matches = (p: Person) =>
          (where.OR ?? []).some((clause) =>
            'suiteAdmin' in clause
              ? p.suite === true
              : p.roles.some((r) =>
                  clause.roles.some.OR.some(
                    (f) => f.system === r.system && f.role === r.role,
                  ),
                ),
          );
        return Promise.resolve(
          people
            .filter((p) => p.isActive !== false && !p.deletedAt && matches(p))
            .map(row),
        );
      },
    },
  } as unknown as PrismaService;
}

const person = (
  id: string,
  roles: [string, SystemType][] = [],
  extra: Partial<Person> = {},
): Person => ({
  id,
  name: id,
  email: `${id}@test.com`,
  roles: roles.map(([role, system]) => ({ role, system })),
  ...extra,
});

/** Sends the alerts and answers who got an email, with the sentences each one listed. */
async function recipients(
  people: Person[],
  actorId: string | null,
  alerts: AdminAlert[],
): Promise<Record<string, string[]>> {
  const mails: { to: string; text: string }[] = [];
  const mail = {
    sendMail: (m: { to: string; text: string }) => {
      mails.push(m);
      return Promise.resolve();
    },
  } as unknown as MailService;
  const config = {
    get: () => 'http://localhost:8000',
  } as unknown as ConfigService<Env, true>;
  const service = new AdminAlertsService(
    fakePrisma(people),
    catalog,
    mail,
    config,
  );
  await service.send(actorId, alerts);
  await service.flush();
  return Object.fromEntries(
    mails.map((m) => [
      m.to.replace('@test.com', ''),
      m.text.split('\n').filter((l) => l.includes('@test.com')),
    ]),
  );
}

const suiteAdmin = person('suite', [], { suite: true });
const vrmsAdmin = person('vrmsAdmin', [[ADMIN, SystemType.VRMS]]);
const vrmsAdmin2 = person('vrmsAdmin2', [[ADMIN, SystemType.VRMS]]);
const vmmsAdmin = person('vmmsAdmin', [[ADMIN, SystemType.VMMS]]);
const mechanic = person('mech', [['MECHANIC', SystemType.VRMS]]);
const shared = person('shared', [
  ['MECHANIC', SystemType.VRMS],
  ['MECHANIC', SystemType.VMMS],
]);
const everyone = [
  suiteAdmin,
  vrmsAdmin,
  vrmsAdmin2,
  vmmsAdmin,
  mechanic,
  shared,
];

describe('AdminAlertsService recipients (admin model)', () => {
  it('an event about a plain person goes to their system admins only, actor included', async () => {
    const got = await recipients(everyone, 'vrmsAdmin', [
      { kind: 'ADMIN_UNLOCKED', targetId: 'mech' },
    ]);
    expect(Object.keys(got).sort()).toEqual(['vrmsAdmin', 'vrmsAdmin2']);
    expect(got.vrmsAdmin).toEqual([
      'mech (mech@test.com) was unlocked by an admin.',
    ]);
  });

  it('a shared person reaches the admins of every system they are in', async () => {
    const got = await recipients(everyone, 'vrmsAdmin', [
      { kind: 'ADMIN_CODE_SENT', targetId: 'shared' },
    ]);
    expect(Object.keys(got).sort()).toEqual([
      'vmmsAdmin',
      'vrmsAdmin',
      'vrmsAdmin2',
    ]);
  });

  it('a shared person taken off one system reaches only that system admins', async () => {
    const got = await recipients(everyone, 'vrmsAdmin', [
      {
        kind: 'SYSTEM_ACCESS_OFF',
        targetId: 'shared',
        systems: [SystemType.VRMS],
        roleSystem: SystemType.VRMS,
      },
    ]);
    expect(Object.keys(got).sort()).toEqual(['vrmsAdmin', 'vrmsAdmin2']);
  });

  it('an event about a system admin also goes to suite admins', async () => {
    const got = await recipients(everyone, 'vrmsAdmin', [
      { kind: 'ADMIN_SESSIONS_ENDED', targetId: 'vrmsAdmin2' },
    ]);
    expect(Object.keys(got).sort()).toEqual([
      'suite',
      'vrmsAdmin',
      'vrmsAdmin2',
    ]);
  });

  it('a person who is admin in another system brings suite admins in, for every line', async () => {
    const dual = person('dual', [
      ['MECHANIC', SystemType.VRMS],
      [ADMIN, SystemType.VMMS],
    ]);
    const got = await recipients([...everyone, dual], 'vrmsAdmin', [
      {
        kind: 'ROLES_CHANGED',
        targetId: 'dual',
        systems: [SystemType.VRMS],
        roleSystem: SystemType.VRMS,
      },
    ]);
    // A VRMS only change: VMMS admins don't get it, suite admins do (dual is an admin account)
    expect(Object.keys(got).sort()).toEqual([
      'suite',
      'vrmsAdmin',
      'vrmsAdmin2',
    ]);
  });

  it('a person who just lost the admin role still counts as an admin account for the save', async () => {
    const got = await recipients(everyone, 'vrmsAdmin', [
      {
        kind: 'ADMIN_ROLE_REMOVED',
        targetId: 'mech',
        systems: [SystemType.VRMS],
        roleSystem: SystemType.VRMS,
      },
      { kind: 'DEACTIVATED', targetId: 'mech' },
    ]);
    expect(Object.keys(got).sort()).toEqual([
      'suite',
      'vrmsAdmin',
      'vrmsAdmin2',
    ]);
    expect(got.suite).toHaveLength(2);
  });

  it('a lockout (no actor) goes to the person system admins', async () => {
    const got = await recipients(everyone, null, [
      { kind: 'LOCKED_OUT', targetId: 'mech' },
    ]);
    expect(Object.keys(got).sort()).toEqual(['vrmsAdmin', 'vrmsAdmin2']);
    expect(got.vrmsAdmin).toEqual([
      'mech (mech@test.com) was locked out after too many wrong passwords.',
    ]);
  });

  it('an event about a suite admin goes to suite admins only', async () => {
    const other = person('suite2', [], { suite: true });
    const got = await recipients([...everyone, other], 'suite', [
      { kind: 'SUITE_ADMIN_ADDED', targetId: 'suite2' },
    ]);
    expect(Object.keys(got).sort()).toEqual(['suite', 'suite2']);
  });

  it('a removed suite admin still hears about their own removal', async () => {
    const removed = person('gone');
    const got = await recipients([...everyone, removed], 'suite', [
      { kind: 'SUITE_ADMIN_REMOVED', targetId: 'gone', notifyTarget: true },
    ]);
    expect(Object.keys(got).sort()).toEqual(['gone', 'suite']);
  });

  it('a matrix edit (no person) goes to that system admins and suite admins', async () => {
    const got = await recipients(everyone, 'suite', [
      {
        kind: 'PERMISSIONS_CHANGED',
        targetId: null,
        systems: [SystemType.VMMS],
        roleSystem: SystemType.VMMS,
        cells: 2,
      },
    ]);
    expect(Object.keys(got).sort()).toEqual(['suite', 'vmmsAdmin']);
  });

  it('inactive and deleted admins get nothing; one email per recipient per save', async () => {
    const off = person('offAdmin', [[ADMIN, SystemType.VRMS]], {
      isActive: false,
    });
    const del = person('delAdmin', [[ADMIN, SystemType.VRMS]], {
      deletedAt: new Date(),
    });
    const got = await recipients([...everyone, off, del], 'vrmsAdmin', [
      { kind: 'ADMIN_UNLOCKED', targetId: 'mech' },
      { kind: 'ADMIN_CODE_SENT', targetId: 'mech' },
    ]);
    expect(Object.keys(got).sort()).toEqual(['vrmsAdmin', 'vrmsAdmin2']);
    expect(got.vrmsAdmin).toHaveLength(2);
  });

  it('a person in no system with no admin standing reaches only the actor', async () => {
    const got = await recipients([...everyone, person('loner')], 'suite', [
      { kind: 'RESTORED', targetId: 'loner' },
    ]);
    expect(Object.keys(got)).toEqual(['suite']);
  });

  it('a lockout of a person in no system reaches nobody (no actor)', async () => {
    const got = await recipients([...everyone, person('loner')], null, [
      { kind: 'LOCKED_OUT', targetId: 'loner' },
    ]);
    expect(got).toEqual({});
  });

  // Every person event of the table, about a plain VRMS person: VRMS admins and the actor only
  it.each([
    ['ACCOUNT_CREATED', true],
    ['ACCESS_GIVEN', true],
    ['ROLES_CHANGED', true],
    ['SYSTEM_ACCESS_ON', true],
    ['ACCESS_REMOVED', true],
    ['SUITE_ROLE_GIVEN', true],
    ['SUITE_ACCOUNT_CREATED', true],
    ['ADMIN_EMAIL_CHANGED', false],
    ['ADMIN_CODE_SENT', false],
    ['ADMIN_UNLOCKED', false],
    ['ADMIN_SESSIONS_ENDED', false],
    ['DEACTIVATED', false],
    ['REACTIVATED', false],
    ['RESTORED', false],
  ] as const)(
    '%s about a plain person goes to their system admins, not suite admins',
    async (kind, namesSystem) => {
      const alert: AdminAlert = namesSystem
        ? {
            kind,
            targetId: 'mech',
            systems: [SystemType.VRMS],
            roleSystem: SystemType.VRMS,
            role: kind === 'SUITE_ROLE_GIVEN' ? 'MECHANIC' : undefined,
          }
        : { kind, targetId: 'mech' };
      const got = await recipients(everyone, 'vrmsAdmin', [alert]);
      expect(Object.keys(got).sort()).toEqual(['vrmsAdmin', 'vrmsAdmin2']);
      expect(got.vrmsAdmin).toHaveLength(1);
    },
  );

  it('suite admin and recovery lines skip the person system admins', async () => {
    // Suite admins hold no roles; the rule must not lean on that
    const odd = person('odd', [['MECHANIC', SystemType.VRMS]], {
      suite: true,
    });
    for (const kind of [
      'SUITE_ADMIN_ADDED',
      'SUITE_ADMIN_REMOVED',
      'ADMIN_RECOVERY',
    ] as const) {
      const got = await recipients([...everyone, odd], null, [
        { kind, targetId: 'odd' },
      ]);
      expect(Object.keys(got).sort()).toEqual(['odd', 'suite']);
    }
  });

  it('the actor gets their copy even when the rule would not reach them', async () => {
    const got = await recipients(everyone, 'suite', [
      { kind: 'DEACTIVATED', targetId: 'mech' },
    ]);
    expect(Object.keys(got).sort()).toEqual([
      'suite',
      'vrmsAdmin',
      'vrmsAdmin2',
    ]);
  });

  it('an actor who is a recipient gets every line of the save, in one email', async () => {
    const got = await recipients(everyone, 'vrmsAdmin', [
      {
        kind: 'ROLES_CHANGED',
        targetId: 'shared',
        systems: [SystemType.VRMS],
        roleSystem: SystemType.VRMS,
      },
      {
        kind: 'ACCESS_REMOVED',
        targetId: 'shared',
        systems: [SystemType.VMMS],
        roleSystem: SystemType.VMMS,
      },
    ]);
    expect(got.vrmsAdmin).toHaveLength(2);
    expect(got.vrmsAdmin2).toHaveLength(1);
    expect(got.vmmsAdmin).toHaveLength(1);
  });

  it('an inactive or deleted actor gets no copy', async () => {
    const gone = person('goneActor', [], {
      suite: true,
      deletedAt: new Date(),
    });
    const got = await recipients([...everyone, gone], 'goneActor', [
      { kind: 'RESTORED', targetId: 'mech' },
    ]);
    expect(Object.keys(got).sort()).toEqual(['vrmsAdmin', 'vrmsAdmin2']);
  });
});
