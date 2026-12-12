import type { SystemType } from '@prisma/client';
import {
  PERMISSION_KEY_RE,
  ROLE_CEILINGS,
  type PermissionDefinition,
  type RoleCeiling,
  type SystemDefinition,
} from './catalog.types';
import { cellsAboveCeiling, effectiveCeiling } from './role-ceiling';

// Spec 0013, AC-25: what `catalog:sync` changes in a system's permission matrix, and every reason
// it refuses. Pure, like catalog-plan.ts: the runner reads the database, calls
// planPermissionSync, and writes the plan in the same transaction as the role plan, only when
// neither has errors.

/** The actor name on every `permission_changes` row the sync writes (AC-25). */
export const CATALOG_SYNC_ACTOR = 'Catalog sync';
/** Suite spec 0024, AC-6: the note on every ceiling turn off row the sync writes. */
export const CEILING_OFF_NOTE = 'Above its level, turned off';

const LABEL_MAX = 100;
const GROUP_MAX = 40;
const DESCRIPTION_MAX = 300;

export type CurrentPermission = {
  system: SystemType;
  key: string;
  label: string;
  group: string;
  /** The section inside the group, or null when the group has none. */
  subgroup: string | null;
  description: string;
  sortOrder: number;
  lockedRoles: string[];
  /** Suite spec 0018: the roles whose default is on, sorted (Reset to defaults reads it). */
  defaultRoles: string[];
  /** Suite spec 0024, AC-1: only a locked (admin) role may hold this key. */
  adminOnly: boolean;
};

export type CurrentCell = {
  system: SystemType;
  role: string;
  key: string;
  allowed: boolean;
};

export type PermissionRow = Omit<CurrentPermission, 'system'>;

export type CellRow = { role: string; key: string; allowed: boolean };

/** One `permission_changes` row the sync writes: `before` or `after` null for a new or gone cell. */
export type CellChange = {
  role: string;
  key: string;
  before: boolean | null;
  after: boolean | null;
  note?: string;
};

export type PermissionPlan = {
  system: SystemType;
  /** `system_permissions` rows to write: new keys, and keys whose label, order, locks, defaults or adminOnly changed. */
  upserts: PermissionRow[];
  /** Keys that left the file. Their cells are in `cellDeletes`. */
  deletes: string[];
  /** Missing cells, written with their default and no history row. */
  cellInserts: CellRow[];
  /** Locked cells (locked role or lockedRoles) that differed from their default, set back to it. */
  cellResets: CellRow[];
  /** Suite spec 0024, AC-6: on cells above their role's ceiling, turned off before any write. */
  ceilingOffs: CellRow[];
  /** Cells whose key or role left the file; deleted before the key or role goes. */
  cellDeletes: { role: string; key: string }[];
  /** One history row per reset, ceiling turn off or deleted cell. */
  changes: CellChange[];
  /** True when anything above is not empty: the matrix version goes up by one. */
  bump: boolean;
};

function rowsOf(definitions: PermissionDefinition[]): PermissionRow[] {
  return definitions.map((p, index) => ({
    key: p.key,
    label: p.label,
    group: p.group,
    subgroup: p.subgroup ?? null,
    description: p.description,
    sortOrder: index,
    lockedRoles: [...(p.lockedRoles ?? [])].sort(),
    defaultRoles: Object.keys(p.defaults)
      .filter((role) => p.defaults[role])
      .sort(),
    adminOnly: p.adminOnly === true,
  }));
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameRow(a: PermissionRow, b: PermissionRow): boolean {
  return (
    a.label === b.label &&
    a.group === b.group &&
    a.subgroup === b.subgroup &&
    a.description === b.description &&
    a.sortOrder === b.sortOrder &&
    sameList(a.lockedRoles, b.lockedRoles) &&
    sameList(a.defaultRoles, b.defaultRoles) &&
    a.adminOnly === b.adminOnly
  );
}

function textError(
  system: SystemType,
  key: string,
  field: string,
  value: unknown,
  max: number,
): string | null {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > max
  ) {
    return `${system} permission ${key}: ${field} must be 1 to ${max} characters`;
  }
  return null;
}

/** Every reason the permissions in one system's file can't be synced (AC-25, spec 0024 AC-2). */
export function permissionFileErrors(definition: SystemDefinition): string[] {
  const { system } = definition;
  const permissions = definition.permissions ?? [];
  // Spec 0024, AC-11: systems without permissions run no permission or ceiling validation
  if (permissions.length === 0) return [];

  const roles = new Set(definition.roles.map((r) => r.code));
  const errors: string[] = [];

  for (const role of definition.roles) {
    if (role.ceiling !== undefined && !ROLE_CEILINGS.includes(role.ceiling)) {
      errors.push(
        `${system} role ${role.code}: ceiling must be one of ${ROLE_CEILINGS.join(', ')}`,
      );
    } else if (role.isSystemAdmin && effectiveCeiling(role) !== 'locked') {
      errors.push(
        `${system} role ${role.code}: the isSystemAdmin role must have ceiling 'locked'`,
      );
    }
  }

  const seen = new Set<string>();
  for (const p of permissions) {
    const key = String(p.key);
    if (!PERMISSION_KEY_RE.test(key) || key.length > 60) {
      errors.push(
        `${system} permission ${key}: the key must be dotted lower case words, at most 60 characters`,
      );
    }
    if (seen.has(key))
      errors.push(`${system} permission ${key} is listed twice`);
    seen.add(key);
    for (const e of [
      textError(system, key, 'label', p.label, LABEL_MAX),
      textError(system, key, 'group', p.group, GROUP_MAX),
      p.subgroup === undefined
        ? null
        : textError(system, key, 'subgroup', p.subgroup, GROUP_MAX),
      textError(system, key, 'description', p.description, DESCRIPTION_MAX),
    ]) {
      if (e) errors.push(e);
    }
    const defaults = p.defaults ?? {};
    for (const role of Object.keys(defaults)) {
      if (!roles.has(role))
        errors.push(
          `${system} permission ${key}: the default names ${role}, which ${system} doesn't have`,
        );
      else if (typeof defaults[role] !== 'boolean')
        errors.push(
          `${system} permission ${key}: the default for ${role} must be true or false`,
        );
    }
    for (const role of roles) {
      if (!(role in defaults))
        errors.push(`${system} permission ${key}: no default for ${role}`);
    }
    if (p.adminOnly === true) {
      for (const role of definition.roles) {
        if (!role.isSystemAdmin && defaults[role.code] === true) {
          errors.push(
            `${system} permission ${key}: adminOnly key can't default to on for non-admin role ${role.code}`,
          );
        }
      }
    }
    const locked = p.lockedRoles ?? [];
    if (new Set(locked).size !== locked.length)
      errors.push(`${system} permission ${key}: a locked role is listed twice`);
    for (const role of locked) {
      if (!roles.has(role))
        errors.push(
          `${system} permission ${key}: the lock names ${role}, which ${system} doesn't have`,
        );
    }
  }
  errors.push(...subgroupErrors(system, permissions));
  return errors;
}

/**
 * Subgroups: in a group every key has one or none does (a key without one would have no switch),
 * and a subgroup's keys sit next to each other, so the page shows catalog order.
 */
function subgroupErrors(
  system: SystemType,
  permissions: PermissionDefinition[],
): string[] {
  const errors: string[] = [];
  const byGroup = new Map<string, PermissionDefinition[]>();
  for (const p of permissions) {
    const list = byGroup.get(p.group) ?? [];
    list.push(p);
    byGroup.set(p.group, list);
  }
  for (const [group, list] of byGroup) {
    const without = list.filter((p) => p.subgroup === undefined);
    if (without.length > 0 && without.length < list.length) {
      errors.push(
        `${system} group ${group}: every key needs a subgroup once one has, missing on ${without.map((p) => p.key).join(', ')}`,
      );
      continue;
    }
    const done = new Set<string>();
    let current: string | undefined;
    for (const p of list) {
      if (p.subgroup === undefined || p.subgroup === current) continue;
      if (current !== undefined) done.add(current);
      if (done.has(p.subgroup)) {
        errors.push(
          `${system} group ${group}: the keys of subgroup ${p.subgroup} must sit next to each other (${p.key})`,
        );
      }
      current = p.subgroup;
    }
  }
  return errors;
}

export type CurrentCustomRole =
  string | { code: string; ceiling: RoleCeiling | null };

/**
 * The plan for one system (AC-25, spec 0024 AC-6): write `system_permissions` from the file,
 * insert missing cells with their default, reset every locked cell (locked role or lockedRoles)
 * to its default, turn off any remaining on cell above its role's ceiling (built in or custom,
 * live or archived), and delete the cells of keys or roles that left the file (custom roles
 * never count as left). Call it only when permissionFileErrors found nothing.
 */
export function planPermissionSync(
  definition: SystemDefinition,
  current: {
    permissions: CurrentPermission[];
    cells: CurrentCell[];
    /**
     * Suite spec 0018 child 0002, AC-30 (amended by spec 0024, AC-6): the system's custom roles
     * (live or archived). The sync never adds or resets custom cells, except turning off cells
     * above their stored `level` ceiling or removing cells when the key itself leaves the file.
     */
    customRoles?: readonly CurrentCustomRole[];
  },
): PermissionPlan {
  const { system } = definition;
  const definitions = definition.permissions ?? [];
  const roles = definition.roles.map((r) => r.code);
  const wanted = rowsOf(definitions);
  const wantedKeys = new Set(wanted.map((p) => p.key));
  const roleSet = new Set(roles);
  const customRoleList: { code: string; ceiling: RoleCeiling | null }[] = (
    current.customRoles ?? []
  ).map((r) =>
    typeof r === 'string'
      ? { code: r, ceiling: 'level' }
      : { code: r.code, ceiling: r.ceiling ?? 'level' },
  );
  const customSet = new Set(customRoleList.map((r) => r.code));

  const builtInRoles = definition.roles.map((r) => ({
    code: r.code,
    ceiling: definitions.length > 0 ? effectiveCeiling(r) : null,
  }));
  const builtInCeiling = new Map(builtInRoles.map((r) => [r.code, r.ceiling]));

  const existing = new Map(
    current.permissions
      .filter((p) => p.system === system)
      .map((p) => [p.key, p]),
  );
  const upserts = wanted.filter((row) => {
    const now = existing.get(row.key);
    return (
      !now ||
      !sameRow(row, {
        ...now,
        lockedRoles: [...now.lockedRoles].sort(),
        defaultRoles: [...now.defaultRoles].sort(),
      })
    );
  });
  const deletes = [...existing.keys()]
    .filter((key) => !wantedKeys.has(key))
    .sort();

  const cells = current.cells.filter((c) => c.system === system);
  const cellAt = new Map(cells.map((c) => [`${c.role}|${c.key}`, c]));
  const changes: CellChange[] = [];

  const cellDeletes = cells
    .filter(
      (c) =>
        !wantedKeys.has(c.key) ||
        (!roleSet.has(c.role) && !customSet.has(c.role)),
    )
    .sort((a, b) => a.key.localeCompare(b.key) || a.role.localeCompare(b.role))
    .map((c) => {
      changes.push({
        role: c.role,
        key: c.key,
        before: c.allowed,
        after: null,
      });
      return { role: c.role, key: c.key };
    });

  const cellInserts: CellRow[] = [];
  const cellResets: CellRow[] = [];
  const resetKeys = new Set<string>();
  for (const p of definitions) {
    const locked = new Set(p.lockedRoles ?? []);
    for (const role of roles) {
      const allowed = p.defaults[role];
      const cell = cellAt.get(`${role}|${p.key}`);
      if (!cell) {
        cellInserts.push({ role, key: p.key, allowed });
      } else if (
        (builtInCeiling.get(role) === 'locked' || locked.has(role)) &&
        cell.allowed !== allowed
      ) {
        cellResets.push({ role, key: p.key, allowed });
        resetKeys.add(`${role}|${p.key}`);
        changes.push({
          role,
          key: p.key,
          before: cell.allowed,
          after: allowed,
        });
      }
    }
  }

  const deleteKeys = new Set(cellDeletes.map((c) => `${c.role}|${c.key}`));
  const remainingCells = cells.filter(
    (c) =>
      !deleteKeys.has(`${c.role}|${c.key}`) &&
      !resetKeys.has(`${c.role}|${c.key}`),
  );
  const ceilingOffs: CellRow[] = cellsAboveCeiling(
    [...builtInRoles, ...customRoleList],
    wanted,
    remainingCells,
  )
    .sort((a, b) => a.role.localeCompare(b.role) || a.key.localeCompare(b.key))
    .map(({ role, key }) => {
      changes.push({
        role,
        key,
        before: true,
        after: false,
        note: CEILING_OFF_NOTE,
      });
      return { role, key, allowed: false };
    });

  return {
    system,
    upserts,
    deletes,
    cellInserts,
    cellResets,
    ceilingOffs,
    cellDeletes,
    changes,
    bump:
      upserts.length +
        deletes.length +
        cellInserts.length +
        cellResets.length +
        ceilingOffs.length +
        cellDeletes.length >
      0,
  };
}

/** One line per system for the sync's output, or a quiet line when nothing changes. */
export function describePermissionPlan(plan: PermissionPlan): string {
  if (!plan.bump) return `${plan.system} permissions: no changes`;
  const parts = [
    plan.upserts.length && `${plan.upserts.length} keys written`,
    plan.deletes.length && `${plan.deletes.length} keys removed`,
    plan.cellInserts.length && `${plan.cellInserts.length} cells added`,
    plan.cellResets.length && `${plan.cellResets.length} locked cells reset`,
    plan.ceilingOffs.length &&
      `${plan.ceilingOffs.length} above ceiling turned off (${plan.ceilingOffs.map((c) => `${c.role} ${c.key}`).join(', ')})`,
    plan.cellDeletes.length && `${plan.cellDeletes.length} cells removed`,
  ].filter(Boolean);
  return `${plan.system} permissions: ${parts.join(', ')}`;
}
