import { CATALOG } from '../../../prisma/catalog';
import type { PermissionDefinition, SystemDefinition } from './catalog.types';
import {
  CEILING_OFF_NOTE,
  describePermissionPlan,
  permissionFileErrors,
  planPermissionSync,
  type CurrentCell,
  type CurrentPermission,
} from './permission-plan';

// Spec 0013, AC-25: the permission half of catalog:sync.

const roles = [
  { code: 'ADMIN', name: 'Admin', description: 'a', isSystemAdmin: true },
  { code: 'MECHANIC', name: 'Mechanic', description: 'b' },
];

function system(
  permissions: SystemDefinition['permissions'],
): SystemDefinition {
  return {
    system: 'VRMS',
    name: 'VRMS',
    description: 'x',
    maxRolesPerUser: 1,
    roles,
    permissions,
  };
}

const view = {
  key: 'ticket.view',
  label: 'See tickets',
  group: 'Tickets',
  description: 'Open tickets.',
  defaults: { ADMIN: true, MECHANIC: true },
};
const locked = {
  key: 'team.manage',
  label: 'Manage the team',
  group: 'Admin',
  description: 'Reassign work.',
  defaults: { ADMIN: true, MECHANIC: false },
  lockedRoles: ['ADMIN'],
};

function row(
  p: PermissionDefinition,
  sortOrder: number,
  lockedRoles: string[] = [],
  adminOnly = p.adminOnly === true,
): CurrentPermission {
  return {
    system: 'VRMS',
    key: p.key,
    label: p.label,
    group: p.group,
    subgroup: p.subgroup ?? null,
    description: p.description,
    sortOrder,
    lockedRoles,
    defaultRoles: Object.keys(p.defaults)
      .filter((role) => p.defaults[role])
      .sort(),
    adminOnly,
  };
}

function cell(role: string, key: string, allowed: boolean): CurrentCell {
  return { system: 'VRMS', role, key, allowed };
}

describe('permissionFileErrors (AC-25)', () => {
  it('accepts every system file in the catalog', () => {
    for (const definition of CATALOG)
      expect(permissionFileErrors(definition)).toEqual([]);
  });

  it('refuses a default or a lock naming a role the system does not have', () => {
    const errors = permissionFileErrors(
      system([
        {
          ...view,
          defaults: { ADMIN: true, MECHANIC: true, DRIVER: true },
          lockedRoles: ['HELPER'],
        },
      ]),
    );
    expect(errors).toEqual([
      expect.stringContaining('the default names DRIVER'),
      expect.stringContaining('the lock names HELPER'),
    ]);
  });

  it('refuses a missing default, a repeated key and a bad key', () => {
    const errors = permissionFileErrors(
      system([
        { ...view, defaults: { ADMIN: true } },
        view,
        { ...view, key: 'Ticket' },
      ]),
    );
    expect(errors).toEqual([
      expect.stringContaining('no default for MECHANIC'),
      expect.stringContaining('listed twice'),
      expect.stringContaining('dotted lower case'),
    ]);
  });

  it('refuses a bad subgroup, a group where only some keys have one, and a split subgroup', () => {
    const work = { ...view, key: 'ticket.work', subgroup: 'Daily work' };
    const costs = { ...view, key: 'ticket.costs.view', subgroup: 'Costs' };
    expect(
      permissionFileErrors(
        system([{ ...view, subgroup: 'Daily work' }, work, costs, locked]),
      ),
    ).toEqual([]);
    expect(
      permissionFileErrors(system([{ ...view, subgroup: '' }, work])),
    ).toEqual([expect.stringContaining('subgroup must be 1 to 40 characters')]);
    expect(
      permissionFileErrors(system([{ ...view, subgroup: 'x'.repeat(41) }])),
    ).toEqual([expect.stringContaining('subgroup must be 1 to 40 characters')]);
    expect(permissionFileErrors(system([view, work]))).toEqual([
      'VRMS group Tickets: every key needs a subgroup once one has, missing on ticket.view',
    ]);
    expect(
      permissionFileErrors(
        system([{ ...view, subgroup: 'Daily work' }, costs, work]),
      ),
    ).toEqual([
      'VRMS group Tickets: the keys of subgroup Daily work must sit next to each other (ticket.work)',
    ]);
  });

  it('puts every VRMS Tickets key in a subgroup, and keeps the powers apart from daily work', () => {
    const vrms = CATALOG.find((d) => d.system === 'VRMS')!;
    const tickets = (vrms.permissions ?? []).filter(
      (p) => p.group === 'Tickets',
    );
    expect(tickets).toHaveLength(26);
    const subgroups = new Map<string, string[]>();
    for (const p of tickets) {
      expect(p.subgroup).toBeDefined();
      subgroups.set(p.subgroup!, [
        ...(subgroups.get(p.subgroup!) ?? []),
        p.key,
      ]);
    }
    expect([...subgroups.keys()]).toEqual([
      'Daily work',
      'Assigning and planning',
      'Costs and documents',
      'Outside shops',
      'Checking work',
      'Overrides and approvals',
    ]);
    expect(subgroups.get('Overrides and approvals')).toEqual([
      'ticket.outsource.approve',
      'ticket.administer',
      'ticket.unlock',
      'ticket.status.override',
      'ticket.files.remove_vmms',
    ]);
    // Closing a shop job and approving its cost never come on in one press
    expect(subgroups.get('Outside shops')).not.toContain(
      'ticket.outsource.approve',
    );
    // Other groups have no subgroups
    for (const p of vrms.permissions ?? []) {
      if (p.group !== 'Tickets') expect(p.subgroup).toBeUndefined();
    }
  });

  // covers: suite spec 0024 AC-2, AC-11
  it('refuses a non-locked isSystemAdmin role and an adminOnly key defaulting on for a non-admin role', () => {
    const badAdmin: SystemDefinition = {
      ...system([view]),
      roles: [
        {
          code: 'ADMIN',
          name: 'Admin',
          description: 'a',
          isSystemAdmin: true,
          ceiling: 'level',
        },
        { code: 'MECHANIC', name: 'Mechanic', description: 'b' },
      ],
    };
    expect(permissionFileErrors(badAdmin)).toEqual([
      expect.stringContaining("must have ceiling 'locked'"),
    ]);

    const badAdminOnly = system([
      {
        ...locked,
        adminOnly: true,
        defaults: { ADMIN: true, MECHANIC: true },
      },
    ]);
    expect(permissionFileErrors(badAdminOnly)).toEqual([
      expect.stringContaining('adminOnly key'),
    ]);

    const noPermissions: SystemDefinition = {
      ...badAdmin,
      permissions: undefined,
    };
    expect(permissionFileErrors(noPermissions)).toEqual([]);
  });
});

describe('planPermissionSync (AC-25)', () => {
  it('inserts every missing cell with its default and bumps once', () => {
    const plan = planPermissionSync(system([view, locked]), {
      permissions: [],
      cells: [],
    });
    expect(plan.upserts.map((p) => p.key)).toEqual([
      'ticket.view',
      'team.manage',
    ]);
    expect(plan.cellInserts).toEqual([
      { role: 'ADMIN', key: 'ticket.view', allowed: true },
      { role: 'MECHANIC', key: 'ticket.view', allowed: true },
      { role: 'ADMIN', key: 'team.manage', allowed: true },
      { role: 'MECHANIC', key: 'team.manage', allowed: false },
    ]);
    expect(plan.changes).toEqual([]);
    expect(plan.bump).toBe(true);
  });

  it('never overwrites an unlocked cell within ceiling, and changes nothing when the matrix matches', () => {
    const plan = planPermissionSync(system([view, locked]), {
      permissions: [row(view, 0), row(locked, 1, ['ADMIN'])],
      cells: [
        cell('ADMIN', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', false),
        cell('ADMIN', 'team.manage', true),
        cell('MECHANIC', 'team.manage', true),
      ],
    });
    expect(plan.cellResets).toEqual([]);
    expect(plan.ceilingOffs).toEqual([]);
    expect(plan.bump).toBe(false);
  });

  it('sets a locked cell back to its default with one history row', () => {
    const plan = planPermissionSync(system([locked]), {
      permissions: [row(locked, 0, ['ADMIN'])],
      cells: [
        cell('ADMIN', 'team.manage', false),
        cell('MECHANIC', 'team.manage', false),
      ],
    });
    expect(plan.cellResets).toEqual([
      { role: 'ADMIN', key: 'team.manage', allowed: true },
    ]);
    expect(plan.changes).toEqual([
      { role: 'ADMIN', key: 'team.manage', before: false, after: true },
    ]);
    expect(plan.bump).toBe(true);
  });

  it('deletes the cells of a dropped key, one history row each with after null', () => {
    const plan = planPermissionSync(system([view]), {
      permissions: [row(view, 0), row(locked, 1, ['ADMIN'])],
      cells: [
        cell('ADMIN', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', true),
        cell('ADMIN', 'team.manage', true),
        cell('MECHANIC', 'team.manage', false),
      ],
    });
    expect(plan.deletes).toEqual(['team.manage']);
    expect(plan.cellDeletes).toEqual([
      { role: 'ADMIN', key: 'team.manage' },
      { role: 'MECHANIC', key: 'team.manage' },
    ]);
    expect(plan.changes).toEqual([
      { role: 'ADMIN', key: 'team.manage', before: true, after: null },
      { role: 'MECHANIC', key: 'team.manage', before: false, after: null },
    ]);
  });

  it('rewrites a key whose label or lock changed, without touching its cells', () => {
    const plan = planPermissionSync(
      system([{ ...view, label: 'See your tickets' }]),
      {
        permissions: [row(view, 0)],
        cells: [
          cell('ADMIN', 'ticket.view', true),
          cell('MECHANIC', 'ticket.view', true),
        ],
      },
    );
    expect(plan.upserts).toEqual([
      expect.objectContaining({
        key: 'ticket.view',
        label: 'See your tickets',
      }),
    ]);
    expect(plan.cellInserts).toEqual([]);
    expect(plan.bump).toBe(true);
  });

  it('writes default_roles from the defaults, sorted (suite spec 0018, AC-17)', () => {
    const plan = planPermissionSync(system([view, locked]), {
      permissions: [],
      cells: [],
    });
    expect(plan.upserts.map((p) => [p.key, p.defaultRoles])).toEqual([
      ['ticket.view', ['ADMIN', 'MECHANIC']],
      ['team.manage', ['ADMIN']],
    ]);
  });

  it('rewrites a key whose defaults changed, without touching its cells (AC-17)', () => {
    const plan = planPermissionSync(
      system([{ ...view, defaults: { ADMIN: true, MECHANIC: false } }]),
      {
        permissions: [row(view, 0)],
        cells: [
          cell('ADMIN', 'ticket.view', true),
          cell('MECHANIC', 'ticket.view', true),
        ],
      },
    );
    expect(plan.upserts).toEqual([
      expect.objectContaining({ key: 'ticket.view', defaultRoles: ['ADMIN'] }),
    ]);
    expect(plan.cellResets).toEqual([]);
    expect(plan.changes).toEqual([]);
    expect(plan.bump).toBe(true);
  });

  it('treats default_roles stored in another order as unchanged (AC-17)', () => {
    const plan = planPermissionSync(system([view]), {
      permissions: [{ ...row(view, 0), defaultRoles: ['MECHANIC', 'ADMIN'] }],
      cells: [
        cell('ADMIN', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', true),
      ],
    });
    expect(plan.bump).toBe(false);
  });

  it('leaves a system with no permissions list with an empty matrix', () => {
    const plan = planPermissionSync(system(undefined), {
      permissions: [],
      cells: [],
    });
    expect(plan.bump).toBe(false);
  });
});

describe('planPermissionSync and custom roles (suite spec 0018 child 0002, AC-30)', () => {
  // covers: suite spec 0018 child 0002 AC-30
  it("keeps a custom role's cells, adds none for it, and removes them only when the key leaves", () => {
    const plan = planPermissionSync(system([view]), {
      permissions: [row(view, 0), row(locked, 1, ['ADMIN'])],
      cells: [
        cell('ADMIN', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', true),
        cell('C_TIRES', 'ticket.view', false),
        cell('ADMIN', 'team.manage', true),
        cell('MECHANIC', 'team.manage', false),
        cell('C_TIRES', 'team.manage', true),
      ],
      customRoles: ['C_TIRES'],
    });

    expect(plan.cellInserts).toEqual([]);
    expect(plan.cellResets).toEqual([]);
    expect(plan.cellDeletes).toEqual([
      { role: 'ADMIN', key: 'team.manage' },
      { role: 'C_TIRES', key: 'team.manage' },
      { role: 'MECHANIC', key: 'team.manage' },
    ]);
    expect(plan.deletes).toEqual(['team.manage']);
  });

  it('still removes the cells of a role that left the file and is not custom', () => {
    const plan = planPermissionSync(system([view]), {
      permissions: [row(view, 0)],
      cells: [
        cell('ADMIN', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', true),
        cell('DRIVER', 'ticket.view', true),
      ],
      customRoles: [],
    });
    expect(plan.cellDeletes).toEqual([{ role: 'DRIVER', key: 'ticket.view' }]);
  });
});

describe('planPermissionSync and role ceilings (suite spec 0024, AC-6)', () => {
  const ceilingDef: SystemDefinition = {
    system: 'VRMS',
    name: 'VRMS',
    description: 'x',
    maxRolesPerUser: 1,
    roles: [
      {
        code: 'ADMIN',
        name: 'Admin',
        description: 'a',
        isSystemAdmin: true,
        ceiling: 'locked',
      },
      {
        code: 'CHIEF_MECHANIC',
        name: 'Chief Mechanic',
        description: 'c',
        ceiling: 'level',
      },
      {
        code: 'MECHANIC',
        name: 'Mechanic',
        description: 'm',
        ceiling: 'defaults',
      },
    ],
    permissions: [
      {
        key: 'ticket.view',
        label: 'See tickets',
        group: 'Tickets',
        description: 'd',
        defaults: { ADMIN: true, CHIEF_MECHANIC: true, MECHANIC: true },
      },
      {
        key: 'ticket.work',
        label: 'Work tickets',
        group: 'Tickets',
        description: 'd',
        defaults: { ADMIN: false, CHIEF_MECHANIC: true, MECHANIC: true },
      },
      {
        key: 'ticket.costs.view',
        label: 'See costs',
        group: 'Tickets',
        description: 'd',
        defaults: { ADMIN: true, CHIEF_MECHANIC: true, MECHANIC: false },
      },
      {
        key: 'ticket.files.remove_any',
        label: 'Remove files',
        group: 'Tickets',
        description: 'd',
        defaults: { ADMIN: true, CHIEF_MECHANIC: true, MECHANIC: false },
        lockedRoles: ['MECHANIC'],
      },
      {
        key: 'audit.view',
        label: 'See audit',
        group: 'Records',
        description: 'd',
        defaults: { ADMIN: true, CHIEF_MECHANIC: false, MECHANIC: false },
        adminOnly: true,
      },
    ],
  };

  const syncedPerms = (): CurrentPermission[] =>
    ceilingDef.permissions!.map((p, i) =>
      row(p, i, p.lockedRoles ?? [], p.adminOnly === true),
    );

  // covers: suite spec 0024 AC-6 (critical scenario)
  it('turns off Mechanic costs and a custom role audit.view with two history rows, bump, and dry run text', () => {
    const plan = planPermissionSync(ceilingDef, {
      permissions: syncedPerms(),
      cells: [
        cell('ADMIN', 'ticket.view', true),
        cell('CHIEF_MECHANIC', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', true),
        cell('ADMIN', 'ticket.work', false),
        cell('CHIEF_MECHANIC', 'ticket.work', true),
        cell('MECHANIC', 'ticket.work', true),
        cell('ADMIN', 'ticket.costs.view', true),
        cell('CHIEF_MECHANIC', 'ticket.costs.view', true),
        cell('MECHANIC', 'ticket.costs.view', true),
        cell('ADMIN', 'ticket.files.remove_any', true),
        cell('CHIEF_MECHANIC', 'ticket.files.remove_any', true),
        cell('MECHANIC', 'ticket.files.remove_any', false),
        cell('ADMIN', 'audit.view', true),
        cell('CHIEF_MECHANIC', 'audit.view', false),
        cell('MECHANIC', 'audit.view', false),
        // Custom role (live or archived) holding an adminOnly key and an allowed non-adminOnly key
        cell('C_LEAD', 'ticket.costs.view', true),
        cell('C_LEAD', 'audit.view', true),
      ],
      customRoles: [{ code: 'C_LEAD', ceiling: 'level' }],
    });

    expect(plan.upserts).toEqual([]);
    expect(plan.cellResets).toEqual([]);
    expect(plan.cellInserts).toEqual([]);
    expect(plan.ceilingOffs).toEqual([
      { role: 'C_LEAD', key: 'audit.view', allowed: false },
      { role: 'MECHANIC', key: 'ticket.costs.view', allowed: false },
    ]);
    expect(plan.changes).toEqual([
      {
        role: 'C_LEAD',
        key: 'audit.view',
        before: true,
        after: false,
        note: CEILING_OFF_NOTE,
      },
      {
        role: 'MECHANIC',
        key: 'ticket.costs.view',
        before: true,
        after: false,
        note: CEILING_OFF_NOTE,
      },
    ]);
    expect(plan.bump).toBe(true);
    const summary = describePermissionPlan(plan);
    expect(summary).toContain('2 above ceiling turned off');
    expect(summary).toContain('C_LEAD audit.view');
    expect(summary).toContain('MECHANIC ticket.costs.view');
  });

  it('resets every Admin drift to default and never logs a lockedRoles cell twice', () => {
    const plan = planPermissionSync(ceilingDef, {
      permissions: syncedPerms(),
      cells: [
        // Admin drifts on non-lockedRoles cells (both directions)
        cell('ADMIN', 'ticket.view', false),
        cell('CHIEF_MECHANIC', 'ticket.view', true),
        cell('MECHANIC', 'ticket.view', true),
        cell('ADMIN', 'ticket.work', true),
        cell('CHIEF_MECHANIC', 'ticket.work', true),
        cell('MECHANIC', 'ticket.work', true),
        cell('ADMIN', 'ticket.costs.view', true),
        cell('CHIEF_MECHANIC', 'ticket.costs.view', true),
        cell('MECHANIC', 'ticket.costs.view', false),
        // MECHANIC lockedRoles cell is on: reset by lockedRoles, must not repeat in ceilingOffs
        cell('ADMIN', 'ticket.files.remove_any', true),
        cell('CHIEF_MECHANIC', 'ticket.files.remove_any', true),
        cell('MECHANIC', 'ticket.files.remove_any', true),
        cell('ADMIN', 'audit.view', true),
        cell('CHIEF_MECHANIC', 'audit.view', false),
        cell('MECHANIC', 'audit.view', false),
      ],
    });

    expect(plan.cellResets).toEqual([
      { role: 'ADMIN', key: 'ticket.view', allowed: true },
      { role: 'ADMIN', key: 'ticket.work', allowed: false },
      { role: 'MECHANIC', key: 'ticket.files.remove_any', allowed: false },
    ]);
    expect(plan.ceilingOffs).toEqual([]);
    expect(plan.changes).toHaveLength(3);
  });

  it('upserts a permission row when adminOnly changes', () => {
    const existing = syncedPerms().map((p) =>
      p.key === 'audit.view' ? { ...p, adminOnly: false } : p,
    );
    const plan = planPermissionSync(ceilingDef, {
      permissions: existing,
      cells: ceilingDef.permissions!.flatMap((p) =>
        ceilingDef.roles.map((r) => cell(r.code, p.key, p.defaults[r.code])),
      ),
    });
    expect(plan.upserts.map((p) => [p.key, p.adminOnly])).toEqual([
      ['audit.view', true],
    ]);
    expect(plan.bump).toBe(true);
  });
  it('writes a subgroup that is new or changed, and moves no cell', () => {
    const def: SystemDefinition = {
      ...ceilingDef,
      permissions: ceilingDef.permissions!.map((p) =>
        p.group === 'Tickets' ? { ...p, subgroup: 'Daily work' } : p,
      ),
    };
    const cells = def.permissions!.flatMap((p) =>
      def.roles.map((r) => cell(r.code, p.key, p.defaults[r.code])),
    );
    // Rows synced before subgroups existed read null
    const plan = planPermissionSync(def, {
      permissions: syncedPerms(),
      cells,
    });
    expect(plan.upserts.map((p) => [p.key, p.subgroup])).toEqual(
      def
        .permissions!.filter((p) => p.group === 'Tickets')
        .map((p) => [p.key, 'Daily work']),
    );
    expect(plan.upserts.every((p) => p.group === 'Tickets')).toBe(true);
    expect(plan.cellInserts).toEqual([]);
    expect(plan.cellResets).toEqual([]);
    expect(plan.ceilingOffs).toEqual([]);
    expect(plan.changes).toEqual([]);

    // Synced again: nothing to write
    const again = planPermissionSync(def, {
      permissions: def.permissions!.map((p, i) =>
        row(p, i, [...(p.lockedRoles ?? [])].sort()),
      ),
      cells,
    });
    expect(again.bump).toBe(false);
  });
});
