import type { RoleCeiling, RoleDefinition } from './catalog.types';

// Suite spec 0024: the one rule deciding whether a role may hold or change a permission cell.
// Used by PATCH /auth/admin/permissions/:system, custom role copy, catalog:sync and the
// GET /auth/admin/roles/:system `blocked` map.

export type CellBlockReason = 'LOCKED' | 'ADMIN_ONLY' | 'NOT_IN_ROLE';
export type CellCeilingStatus = 'free' | CellBlockReason;

export type CeilingRole = {
  code: string;
  ceiling: RoleCeiling | null;
};

export type CeilingPermission = {
  key: string;
  adminOnly: boolean;
  lockedRoles: readonly string[];
  defaultRoles: readonly string[];
};

export type AboveCeilingCell = {
  role: string;
  key: string;
  reason: CellBlockReason;
};

/** Default ceiling for a built in role in a system with permissions (AC-2). */
export function effectiveCeiling(
  role: Pick<RoleDefinition, 'isSystemAdmin' | 'ceiling'>,
): RoleCeiling {
  return role.ceiling ?? (role.isSystemAdmin === true ? 'locked' : 'level');
}

/**
 * The rule (spec 0024):
 * - locked role: every cell LOCKED
 * - lockedRoles cell: LOCKED
 * - adminOnly key on a non locked role: ADMIN_ONLY
 * - defaults role, key default off: NOT_IN_ROLE
 * - otherwise: free
 */
export function cellCeilingStatus(
  role: CeilingRole,
  permission: Omit<CeilingPermission, 'key'>,
): CellCeilingStatus {
  if (role.ceiling === 'locked') return 'LOCKED';
  if (permission.lockedRoles.includes(role.code)) return 'LOCKED';
  if (permission.adminOnly) return 'ADMIN_ONLY';
  if (
    role.ceiling === 'defaults' &&
    !permission.defaultRoles.includes(role.code)
  ) {
    return 'NOT_IN_ROLE';
  }
  return 'free';
}

/**
 * Cells currently on (`allowed: true`) that sit above their role's ceiling: ADMIN_ONLY or
 * NOT_IN_ROLE, or LOCKED when the cell's default is off. Cells for unknown roles or keys are
 * ignored.
 */
export function cellsAboveCeiling(
  roles: readonly CeilingRole[],
  permissions: readonly CeilingPermission[],
  cells: readonly { role: string; key: string; allowed: boolean }[],
): AboveCeilingCell[] {
  const roleByCode = new Map(roles.map((r) => [r.code, r]));
  const permByKey = new Map(permissions.map((p) => [p.key, p]));
  const above: AboveCeilingCell[] = [];
  for (const cell of cells) {
    if (!cell.allowed) continue;
    const role = roleByCode.get(cell.role);
    const perm = permByKey.get(cell.key);
    if (!role || !perm) continue;
    const status = cellCeilingStatus(role, perm);
    if (status === 'ADMIN_ONLY' || status === 'NOT_IN_ROLE') {
      above.push({ role: cell.role, key: cell.key, reason: status });
    } else if (status === 'LOCKED' && !perm.defaultRoles.includes(role.code)) {
      above.push({ role: cell.role, key: cell.key, reason: status });
    }
  }
  return above;
}
