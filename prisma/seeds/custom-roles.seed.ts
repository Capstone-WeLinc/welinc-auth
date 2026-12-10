import { Prisma, RoleEventKind, SystemType } from '@prisma/client';

import { createdFromNote } from '../../src/auth/roles/custom-role-rules';
import type { CatalogView } from './manifest';
import { seedUuid } from './seed-ids';

// VRMS spec 0032, AC-19 and AC-23: custom roles with real job titles. Only VRMS uses WeLinc
// permissions, so only VRMS can have custom roles (`custom-roles.service.ts` refuses the others).
// The rows are the ones the portal's Create writes: a non built in role copied from a built in
// one, its cells, the version raise, and its CREATED and cell history (with seed ids, AC-22).
// people.json gives the roles their members, so a role exists before the people are seeded.

export type SeedCustomRole = {
  system: SystemType;
  code: string;
  name: string;
  description: string;
  /** The built in role it was copied from in the portal */
  from: string;
  /** Days before the run the suite admin made it */
  createdDaysAgo: number;
  /** Cells changed after the copy, days later, with the note the matrix save asks for */
  edit: { daysAfter: number; note: string; cells: Record<string, boolean> };
};

export const SEED_CUSTOM_ROLES: readonly SeedCustomRole[] = [
  {
    system: SystemType.VRMS,
    code: 'C_PARTS_CLERK',
    name: 'Parts clerk',
    description:
      'Encodes parts costs and receipts on every ticket at their garage; does no repair work.',
    from: 'MECHANIC',
    createdDaysAgo: 214,
    edit: {
      daysAfter: 1,
      note: 'Parts clerks see every ticket and encode costs and receipts, but do no repair work.',
      cells: {
        'ticket.view_all': true,
        'ticket.costs.view': true,
        'ticket.costs.edit': true,
        'ticket.documents.add': true,
        'ticket.work': false,
        'ticket.assignable': false,
        'ticket.files.add': false,
        'ticket.checklist.edit': false,
        'ai.use': false,
        'knowledge.suggest': false,
      },
    },
  },
  {
    system: SystemType.VRMS,
    code: 'C_GARAGE_SUPERVISOR',
    name: 'Garage supervisor',
    description:
      'Runs the floor at a busy garage: assigns mechanics and verifies finished work, without the admin tools.',
    from: 'CHIEF_MECHANIC',
    createdDaysAgo: 131,
    edit: {
      daysAfter: 2,
      note: 'Supervisors assign and verify, but unlocking closed tickets and the fix library stay with the chief.',
      cells: {
        'ticket.unlock': false,
        'knowledge.edit': false,
        'ticket.files.remove_any': false,
      },
    },
  },
];

const roleKey = (system: string, code: string) => `${system}:${code}`;

/** The catalog view the manifest check uses, with the seed's custom roles as if they existed. */
export function withSeedCustomRoles(catalog: CatalogView): CatalogView {
  const known = new Set(catalog.roles.map((r) => roleKey(r.system, r.code)));
  return {
    ...catalog,
    roles: [
      ...catalog.roles,
      ...SEED_CUSTOM_ROLES.filter(
        (r) => !known.has(roleKey(r.system, r.code)),
      ).map((r) => ({ system: r.system, code: r.code, isSystemAdmin: false })),
    ],
  };
}

export class SeedCustomRoleError extends Error {}

const createdEventId = (r: SeedCustomRole) =>
  seedUuid(`role-event:${r.system}:${r.code}:created`);

/**
 * Before the people are seeded: makes each seed custom role live, refusing when the code or the
 * name belongs to a role a real person made. Leaves `created_by_id` for `finishSeedCustomRoles`,
 * since the suite admin may not exist yet on a fresh database.
 */
export async function upsertSeedCustomRoles(
  tx: Prisma.TransactionClient,
): Promise<void> {
  for (const r of SEED_CUSTOM_ROLES) {
    const permissions = await tx.systemPermission.count({
      where: { system: r.system },
    });
    if (permissions === 0) {
      throw new SeedCustomRoleError(
        `${r.system} doesn't use WeLinc permissions, so it can't have the custom role ${r.name}.`,
      );
    }
    const source = await tx.systemRole.findUnique({
      where: { system_code: { system: r.system, code: r.from } },
      select: { isBuiltIn: true },
    });
    if (!source?.isBuiltIn) {
      throw new SeedCustomRoleError(
        `${r.name} is copied from ${r.system} ${r.from}, which is not a built in role. Run npm run db:deploy first.`,
      );
    }

    const existing = await tx.systemRole.findUnique({
      where: { system_code: { system: r.system, code: r.code } },
      select: { isBuiltIn: true },
    });
    if (existing?.isBuiltIn) {
      throw new SeedCustomRoleError(
        `${r.system} ${r.code} is a built in role, not the seed's custom role.`,
      );
    }
    if (existing) {
      // A role made in the portal with this code has a CREATED event that isn't the seed's
      const real = await tx.roleEvent.count({
        where: {
          system: r.system,
          role: r.code,
          kind: RoleEventKind.CREATED,
          id: { not: createdEventId(r) },
        },
      });
      if (real > 0) {
        throw new SeedCustomRoleError(
          `${r.system} ${r.code} was made in the portal, so the seed won't take it over. Rename or delete that role first.`,
        );
      }
    }
    const clash = await tx.systemRole.findFirst({
      where: {
        system: r.system,
        code: { not: r.code },
        isBuiltIn: false,
        deletedAt: null,
        name: { equals: r.name, mode: 'insensitive' },
      },
      select: { code: true },
    });
    if (clash) {
      throw new SeedCustomRoleError(
        `There's already a role called ${r.name} in ${r.system} (${clash.code}). Rename it first.`,
      );
    }

    const fields = {
      name: r.name,
      description: r.description,
      // As the portal's Create: custom roles sort by name after the built in ones
      sortOrder: 1000,
      isSystemAdmin: false,
      isBuiltIn: false,
      copiedFrom: r.from,
      // Suite spec 0024 AC-3: a custom role's ceiling is always level
      ceiling: 'level',
      deletedAt: null,
    };
    await tx.systemRole.upsert({
      where: { system_code: { system: r.system, code: r.code } },
      create: { system: r.system, code: r.code, ...fields },
      update: fields,
    });
  }
}

type Cell = { key: string; allowed: boolean };

/** The cells a copy of `from` gets in the portal: its saved cells, a key with no row or an Admin only key is off. */
async function copiedCells(
  tx: Prisma.TransactionClient,
  r: SeedCustomRole,
): Promise<Cell[]> {
  const keys = await tx.systemPermission.findMany({
    where: { system: r.system },
    select: { key: true, adminOnly: true },
    orderBy: { sortOrder: 'asc' },
  });
  const saved = await tx.rolePermission.findMany({
    where: { system: r.system, role: r.from },
    select: { key: true, allowed: true },
  });
  const savedAt = new Map(saved.map((c) => [c.key, c.allowed]));
  // Suite spec 0024 AC-5: the copy never carries an Admin only key
  return keys.map((k) => ({
    key: k.key,
    allowed: k.adminOnly ? false : (savedAt.get(k.key) ?? false),
  }));
}

/**
 * After the people are seeded: the creator, and each role's cells set to the copy plus its edit.
 * Raises the matrix version (as every cell write does) only when a cell changed, so systems
 * polling the matrix refetch only then. Every edited key must be in the catalog (AC-23).
 */
export async function finishSeedCustomRoles(
  tx: Prisma.TransactionClient,
  suiteAdminId: string | null,
): Promise<void> {
  for (const r of SEED_CUSTOM_ROLES) {
    const copy = await copiedCells(tx, r);
    const known = new Set(copy.map((c) => c.key));
    const missing = Object.keys(r.edit.cells).filter((k) => !known.has(k));
    if (missing.length > 0) {
      throw new SeedCustomRoleError(
        `${r.name}: ${r.system} has no permission ${missing.join(', ')}. Run npm run db:deploy first.`,
      );
    }
    await tx.systemRole.update({
      where: { system_code: { system: r.system, code: r.code } },
      data: { createdById: suiteAdminId },
    });

    const want = copy.map((c) => ({
      key: c.key,
      allowed: r.edit.cells[c.key] ?? c.allowed,
    }));
    const have = await tx.rolePermission.findMany({
      where: { system: r.system, role: r.code },
      select: { key: true, allowed: true },
    });
    const haveAt = new Map(have.map((c) => [c.key, c.allowed]));
    const changed = want.filter((c) => haveAt.get(c.key) !== c.allowed);
    const extra = have.filter((c) => !known.has(c.key));
    if (changed.length === 0 && extra.length === 0) continue;

    for (const c of changed) {
      await tx.rolePermission.upsert({
        where: {
          system_role_key: { system: r.system, role: r.code, key: c.key },
        },
        create: {
          system: r.system,
          role: r.code,
          key: c.key,
          allowed: c.allowed,
          updatedById: suiteAdminId,
        },
        update: { allowed: c.allowed, updatedById: suiteAdminId },
      });
    }
    await tx.$executeRaw`INSERT INTO "permission_matrices" ("system", "version", "updated_at")
      VALUES (${r.system}::"SystemType", 2, now())
      ON CONFLICT ("system") DO UPDATE
        SET "version" = "permission_matrices"."version" + 1, "updated_at" = now()`;
  }
}

export type RoleActor = { id: string; name: string; email: string };

/**
 * The history of each seed role, as the portal writes it: CREATED and one cell row per key at the
 * copy (note "Created from …"), then the later edit, one row per cell it changed. Seed ids only.
 */
export async function seedCustomRoleHistory(
  tx: Prisma.TransactionClient,
  now: Date,
  actor: RoleActor,
): Promise<{ roleEvents: number; permissionChanges: number }> {
  const actorColumns = {
    actorId: actor.id,
    actorName: actor.name.slice(0, 100),
    actorEmail: actor.email,
  };
  let roleEvents = 0;
  let permissionChanges = 0;
  for (const r of SEED_CUSTOM_ROLES) {
    const createdAt = new Date(now.getTime() - r.createdDaysAgo * 86_400_000);
    const editedAt = new Date(
      createdAt.getTime() + r.edit.daysAfter * 86_400_000,
    );
    const source = await tx.systemRole.findUniqueOrThrow({
      where: { system_code: { system: r.system, code: r.from } },
      select: { name: true },
    });
    const copy = await copiedCells(tx, r);

    await tx.roleEvent.create({
      data: {
        id: createdEventId(r),
        system: r.system,
        role: r.code,
        kind: RoleEventKind.CREATED,
        fromValue: source.name,
        toValue: r.name,
        ...actorColumns,
        createdAt,
      },
    });
    roleEvents += 1;

    const note = createdFromNote(source.name);
    const rows: Prisma.PermissionChangeCreateManyInput[] = copy.map((c) => ({
      id: seedUuid(`permission-change:${r.system}:${r.code}:${c.key}:created`),
      system: r.system,
      role: r.code,
      key: c.key,
      before: null,
      after: c.allowed,
      ...actorColumns,
      note,
      createdAt,
    }));
    for (const c of copy) {
      const after = r.edit.cells[c.key];
      if (after === undefined || after === c.allowed) continue;
      rows.push({
        id: seedUuid(`permission-change:${r.system}:${r.code}:${c.key}:edit`),
        system: r.system,
        role: r.code,
        key: c.key,
        before: c.allowed,
        after,
        ...actorColumns,
        note: r.edit.note,
        createdAt: editedAt,
      });
    }
    await tx.permissionChange.createMany({ data: rows });
    permissionChanges += rows.length;
  }
  return { roleEvents, permissionChanges };
}

/** Every seed id the custom role history may have used, for the reset (AC-22). */
export async function seedCustomRoleIds(
  tx: Prisma.TransactionClient,
): Promise<{ roleEvents: string[]; permissionChanges: string[] }> {
  const roleEvents: string[] = [];
  const permissionChanges: string[] = [];
  for (const r of SEED_CUSTOM_ROLES) {
    roleEvents.push(createdEventId(r));
    // Every key the system has, so a key the catalog dropped since is still found
    const keys = await tx.systemPermission.findMany({
      where: { system: r.system },
      select: { key: true },
    });
    const seen = await tx.permissionChange.findMany({
      where: { system: r.system, role: r.code },
      select: { key: true },
      distinct: ['key'],
    });
    for (const key of new Set([...keys, ...seen].map((k) => k.key))) {
      permissionChanges.push(
        seedUuid(`permission-change:${r.system}:${r.code}:${key}:created`),
        seedUuid(`permission-change:${r.system}:${r.code}:${key}:edit`),
      );
    }
  }
  return { roleEvents, permissionChanges };
}
