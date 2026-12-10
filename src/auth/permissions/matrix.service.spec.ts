/* eslint-disable @typescript-eslint/require-await -- test doubles */
import { describe, expect, it, jest } from '@jest/globals';
import type { PrismaService } from '../../shared/prisma.service';
import type { AdminAlertsService } from '../admin/admin-alerts.service';
import { MatrixService } from './matrix.service';

// Spec 0013, AC-27: the matrix PATCH rules, on an in memory matrix.

type Cell = { role: string; key: string; allowed: boolean };

function setup() {
  const state = {
    version: 3,
    roles: [
      { code: 'ADMIN', name: 'Admin', ceiling: 'locked' },
      { code: 'CHIEF_MECHANIC', name: 'Chief Mechanic', ceiling: 'level' },
      { code: 'MECHANIC', name: 'Mechanic', ceiling: 'defaults' },
      { code: 'C_LEAD', name: 'Lead Mechanic', ceiling: 'level' },
    ],
    permissions: [
      {
        key: 'ticket.view',
        label: 'See tickets',
        group: 'Tickets',
        description: 'd',
        adminOnly: false,
        lockedRoles: [] as string[],
        defaultRoles: ['ADMIN', 'CHIEF_MECHANIC', 'MECHANIC'],
      },
      {
        key: 'ticket.create',
        label: 'Create tickets and pick mechanics',
        group: 'Tickets',
        description: 'd',
        adminOnly: false,
        lockedRoles: [] as string[],
        defaultRoles: ['ADMIN'],
      },
      {
        key: 'ticket.costs.view',
        label: 'See costs',
        group: 'Tickets',
        description: 'd',
        adminOnly: false,
        lockedRoles: [] as string[],
        defaultRoles: ['ADMIN', 'CHIEF_MECHANIC'],
      },
      {
        key: 'ai.use',
        label: 'Use AI diagnosis',
        group: 'Tickets',
        description: 'd',
        adminOnly: false,
        lockedRoles: [] as string[],
        defaultRoles: ['ADMIN', 'CHIEF_MECHANIC', 'MECHANIC'],
      },
      {
        key: 'team.manage',
        label: 'Manage the team',
        group: 'Admin',
        description: 'd',
        adminOnly: true,
        lockedRoles: ['ADMIN'],
        defaultRoles: ['ADMIN'],
      },
      {
        key: 'settings.manage',
        label: 'Change settings and modules',
        group: 'Admin',
        description: 'd',
        adminOnly: true,
        lockedRoles: ['ADMIN'],
        defaultRoles: ['ADMIN'],
      },
    ],
    cells: [
      { role: 'ADMIN', key: 'ticket.view', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'ticket.view', allowed: true },
      { role: 'MECHANIC', key: 'ticket.view', allowed: false },
      { role: 'C_LEAD', key: 'ticket.view', allowed: true },
      { role: 'ADMIN', key: 'ticket.create', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'ticket.create', allowed: false },
      { role: 'MECHANIC', key: 'ticket.create', allowed: false },
      { role: 'C_LEAD', key: 'ticket.create', allowed: false },
      { role: 'ADMIN', key: 'ticket.costs.view', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'ticket.costs.view', allowed: true },
      { role: 'MECHANIC', key: 'ticket.costs.view', allowed: false },
      { role: 'C_LEAD', key: 'ticket.costs.view', allowed: false },
      { role: 'ADMIN', key: 'ai.use', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'ai.use', allowed: true },
      { role: 'MECHANIC', key: 'ai.use', allowed: true },
      { role: 'C_LEAD', key: 'ai.use', allowed: true },
      { role: 'ADMIN', key: 'team.manage', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'team.manage', allowed: false },
      { role: 'MECHANIC', key: 'team.manage', allowed: false },
      { role: 'C_LEAD', key: 'team.manage', allowed: false },
      { role: 'ADMIN', key: 'settings.manage', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: false },
      { role: 'MECHANIC', key: 'settings.manage', allowed: false },
      { role: 'C_LEAD', key: 'settings.manage', allowed: false },
    ] as Cell[],
    history: [] as Record<string, unknown>[],
  };
  const db = {
    $queryRaw: jest.fn(async () => [{ version: state.version }]),
    $executeRaw: jest.fn(async () => {
      state.version += 1;
      return 1;
    }),
    permissionMatrix: {
      findUnique: jest.fn(async () => ({ version: state.version })),
    },
    systemRole: {
      findMany: jest.fn(async () => state.roles),
    },
    systemPermission: { findMany: jest.fn(async () => state.permissions) },
    rolePermission: {
      findMany: jest.fn(async (args: { where: { allowed?: boolean } }) =>
        state.cells.filter(
          (c) =>
            args.where.allowed === undefined ||
            c.allowed === args.where.allowed,
        ),
      ),
      upsert: jest.fn(
        async (args: {
          where: { system_role_key: { role: string; key: string } };
          update: { allowed: boolean };
        }) => {
          const { role, key } = args.where.system_role_key;
          const cell = state.cells.find(
            (c) => c.role === role && c.key === key,
          );
          if (cell) cell.allowed = args.update.allowed;
        },
      ),
    },
    permissionChange: {
      createMany: jest.fn(async (args: { data: Record<string, unknown>[] }) => {
        state.history.push(...args.data);
      }),
    },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(db),
    ),
  };
  const alerts = {
    send: jest.fn(async (actorId: string | null, list: unknown[]) => {
      void actorId;
      void list;
    }),
  };
  const service = new MatrixService(
    db as unknown as PrismaService,
    alerts as unknown as AdminAlertsService,
  );
  const actor = { id: 'a1', name: 'Suite Admin', email: 'suite@example.com' };
  return { service, state, alerts, actor };
}

const code = (c: string) =>
  expect.objectContaining({ response: expect.objectContaining({ code: c }) });

describe('PATCH /auth/admin/permissions/:system (AC-27)', () => {
  it('saves a granted right with one history row, a bump and one alert', async () => {
    const { service, state, alerts, actor } = setup();
    const matrix = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [{ role: 'MECHANIC', key: 'ticket.view', allowed: true }],
    });
    expect(matrix.version).toBe(4);
    expect(matrix.grants.MECHANIC).toEqual(['ticket.view', 'ai.use']);
    expect(state.history).toEqual([
      expect.objectContaining({
        role: 'MECHANIC',
        key: 'ticket.view',
        before: false,
        after: true,
        actorId: 'a1',
      }),
    ]);
    expect(alerts.send).toHaveBeenCalledWith('a1', [
      expect.objectContaining({
        kind: 'PERMISSIONS_CHANGED',
        systems: ['VRMS'],
        cells: 1,
        targetId: null,
      }),
    ]);
  });

  it('answers 409 MATRIX_STALE when the version is not current, writing nothing', async () => {
    const { service, state, actor } = setup();
    await expect(
      service.update(actor, 'VRMS', {
        version: 2,
        changes: [{ role: 'MECHANIC', key: 'ticket.view', allowed: true }],
      }),
    ).rejects.toEqual(code('MATRIX_STALE'));
    expect(state.history).toEqual([]);
  });

  it('refuses a locked cell, an unknown role and an unknown key', async () => {
    const { service, actor } = setup();
    const one = (role: string, key: string) =>
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [{ role, key, allowed: false }],
        note: 'because of x',
      });
    await expect(one('ADMIN', 'team.manage')).rejects.toEqual(
      code('LOCKED_CELL'),
    );
    await expect(one('DRIVER', 'ticket.view')).rejects.toEqual(
      code('UNKNOWN_ROLE'),
    );
    await expect(one('ADMIN', 'ticket.fly')).rejects.toEqual(
      code('UNKNOWN_PERMISSION'),
    );
  });

  it('needs a note of 5 to 500 characters when a right is taken away', async () => {
    const { service, actor } = setup();
    const take = (note?: string) =>
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'ticket.view', allowed: false },
        ],
        note,
      });
    await expect(take()).rejects.toEqual(code('NOTE_REQUIRED'));
    await expect(take('meh')).rejects.toEqual(code('NOTE_REQUIRED'));
    await expect(take('Chiefs read the board only')).resolves.toMatchObject({
      version: 4,
    });
  });

  it('answers 200 with no bump, no row and no alert when nothing changes', async () => {
    const { service, state, alerts, actor } = setup();
    const matrix = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [{ role: 'CHIEF_MECHANIC', key: 'ticket.view', allowed: true }],
    });
    expect(matrix.version).toBe(3);
    expect(state.history).toEqual([]);
    expect(alerts.send).not.toHaveBeenCalled();
  });

  it('refuses an empty list and the same cell twice with 400 VALIDATION_FAILED', async () => {
    const { service, actor } = setup();
    await expect(
      service.update(actor, 'VRMS', { version: 3, changes: [] }),
    ).rejects.toEqual(code('VALIDATION_FAILED'));
    const cell = { role: 'MECHANIC', key: 'ticket.view', allowed: true };
    await expect(
      service.update(actor, 'VRMS', { version: 3, changes: [cell, cell] }),
    ).rejects.toEqual(code('VALIDATION_FAILED'));
  });
});

describe('PATCH /auth/admin/permissions/:system role ceilings (suite spec 0024, AC-4)', () => {
  // covers: critical scenario 1 (Chief ticket.create saved; Chief settings.manage 409)
  it('allows Chief Mechanic to gain ticket.create and refuses settings.manage with 409 ABOVE_ROLE_LEVEL', async () => {
    const { service, state, actor } = setup();
    const saved = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [
        { role: 'CHIEF_MECHANIC', key: 'ticket.create', allowed: true },
      ],
    });
    expect(saved.version).toBe(4);
    expect(saved.grants.CHIEF_MECHANIC).toContain('ticket.create');

    await expect(
      service.update(actor, 'VRMS', {
        version: 4,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
        ],
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'ABOVE_ROLE_LEVEL',
        message: "Chief Mechanic can't have Change settings and modules.",
        details: {
          cells: [{ role: 'CHIEF_MECHANIC', key: 'settings.manage' }],
        },
      },
    });
    expect(state.version).toBe(4);
  });

  // covers: critical scenario 2 (Mechanic ticket.costs.view 409; Mechanic ai.use off then on saved)
  it('refuses Mechanic ticket.costs.view with 409, and allows Mechanic ai.use off then back on', async () => {
    const { service, actor } = setup();
    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'MECHANIC', key: 'ticket.costs.view', allowed: true },
        ],
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'ABOVE_ROLE_LEVEL',
        message: "Mechanic can't have See costs.",
        details: {
          cells: [{ role: 'MECHANIC', key: 'ticket.costs.view' }],
        },
      },
    });

    const off = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [{ role: 'MECHANIC', key: 'ai.use', allowed: false }],
      note: 'Pause AI for mechanics',
    });
    expect(off.version).toBe(4);
    expect(off.grants.MECHANIC).not.toContain('ai.use');

    const backOn = await service.update(actor, 'VRMS', {
      version: 4,
      changes: [{ role: 'MECHANIC', key: 'ai.use', allowed: true }],
    });
    expect(backOn.version).toBe(5);
    expect(backOn.grants.MECHANIC).toContain('ai.use');
  });

  // covers: critical scenario 3 (Any change to an Admin cell -> 409 LOCKED_CELL)
  it('refuses any change to an Admin cell in either direction with 409 LOCKED_CELL', async () => {
    const { service, state, actor } = setup();
    for (const allowed of [false, true]) {
      await expect(
        service.update(actor, 'VRMS', {
          version: 3,
          changes: [{ role: 'ADMIN', key: 'ticket.view', allowed }],
          note: 'Testing admin lock',
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: {
          code: 'LOCKED_CELL',
          details: { cells: [{ role: 'ADMIN', key: 'ticket.view' }] },
        },
      });
    }
    expect(state.version).toBe(3);
    expect(state.history).toEqual([]);
  });

  it('checks custom roles with their stored level ceiling', async () => {
    const { service, actor } = setup();
    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [{ role: 'C_LEAD', key: 'settings.manage', allowed: true }],
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'ABOVE_ROLE_LEVEL',
        message: "Lead Mechanic can't have Change settings and modules.",
        details: { cells: [{ role: 'C_LEAD', key: 'settings.manage' }] },
      },
    });

    const saved = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [{ role: 'C_LEAD', key: 'ticket.create', allowed: true }],
    });
    expect(saved.grants.C_LEAD).toContain('ticket.create');
  });

  it('refuses the whole request, lists every failing cell in details.cells, and enforces AC-4 check order', async () => {
    const { service, state, actor } = setup();
    // Valid + two above-ceiling cells: nothing saved, both failing cells listed, first named
    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'ticket.create', allowed: true },
          { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
          { role: 'MECHANIC', key: 'ticket.costs.view', allowed: true },
        ],
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'ABOVE_ROLE_LEVEL',
        message: "Chief Mechanic can't have Change settings and modules.",
        details: {
          cells: [
            { role: 'CHIEF_MECHANIC', key: 'settings.manage' },
            { role: 'MECHANIC', key: 'ticket.costs.view' },
          ],
        },
      },
    });
    expect(
      state.cells.find(
        (c) => c.role === 'CHIEF_MECHANIC' && c.key === 'ticket.create',
      )?.allowed,
    ).toBe(false);
    expect(state.history).toEqual([]);

    // Order: UNKNOWN_ROLE beats UNKNOWN_PERMISSION, LOCKED_CELL, ABOVE_ROLE_LEVEL
    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
          { role: 'ADMIN', key: 'ticket.view', allowed: false },
          { role: 'CHIEF_MECHANIC', key: 'no.such.key', allowed: true },
          { role: 'NO_SUCH_ROLE', key: 'ticket.view', allowed: true },
        ],
      }),
    ).rejects.toEqual(code('UNKNOWN_ROLE'));

    // Order: UNKNOWN_PERMISSION beats LOCKED_CELL and ABOVE_ROLE_LEVEL
    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
          { role: 'ADMIN', key: 'ticket.view', allowed: false },
          { role: 'CHIEF_MECHANIC', key: 'no.such.key', allowed: true },
        ],
      }),
    ).rejects.toEqual(code('UNKNOWN_PERMISSION'));

    // Order: LOCKED_CELL beats ABOVE_ROLE_LEVEL
    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
          { role: 'ADMIN', key: 'ticket.view', allowed: false },
        ],
      }),
    ).rejects.toEqual(code('LOCKED_CELL'));
  });

  it('treats allowed: true on a cell already on above ceiling as a no-op, and still needs a note to turn it off', async () => {
    const { service, state, alerts, actor } = setup();
    // Simulate a pre-sync cell that is still on above ceiling
    state.cells.find(
      (c) => c.role === 'CHIEF_MECHANIC' && c.key === 'settings.manage',
    )!.allowed = true;

    const noop = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [
        { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
      ],
    });
    expect(noop.version).toBe(3);
    expect(state.history).toEqual([]);
    expect(alerts.send).not.toHaveBeenCalled();

    await expect(
      service.update(actor, 'VRMS', {
        version: 3,
        changes: [
          { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: false },
        ],
      }),
    ).rejects.toEqual(code('NOTE_REQUIRED'));

    const turnedOff = await service.update(actor, 'VRMS', {
      version: 3,
      changes: [
        { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: false },
      ],
      note: 'Removing pre-sync admin key',
    });
    expect(turnedOff.version).toBe(4);
    expect(turnedOff.grants.CHIEF_MECHANIC).not.toContain('settings.manage');
  });
});
