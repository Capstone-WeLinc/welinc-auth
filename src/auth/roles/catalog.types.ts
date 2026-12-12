import type { SystemType } from '@prisma/client';

// Spec 0004: each system's roles, written in prisma/catalog/<system>.ts and copied into the
// `systems` and `system_roles` tables by `npm run catalog:sync`.

/** A role code as stored in `user_roles.role` and the token's `roles` claim. */
export type RoleCode = string;

export type RoleAssignment = { role: RoleCode; system: SystemType };

/** The shape every role code must have (AC-3, and the DTOs). */
export const ROLE_CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;

/** Suite spec 0024, AC-2: the most a role may ever hold in a system with permissions. */
export const ROLE_CEILINGS = ['locked', 'level', 'defaults'] as const;
export type RoleCeiling = (typeof ROLE_CEILINGS)[number];

export type RoleDefinition = {
  code: RoleCode;
  name: string;
  description: string;
  /** Exactly one role per system carries this: the system's admin (AC-14). */
  isSystemAdmin?: boolean;
  /**
   * Suite spec 0024, AC-2: optional on systems with permissions; defaults to 'locked' for
   * the isSystemAdmin role and 'level' for the others. Left out on systems without permissions.
   */
  ceiling?: RoleCeiling;
};

export type SystemDefinition = {
  system: SystemType;
  name: string;
  /** One line for the portal launcher card, 1 to 200 characters (spec 0007, AC-5). */
  description: string;
  /** A whole number of at least 1, or null for no limit (AC-1). */
  maxRolesPerUser: number | null;
  /** Display order and power order: the first is the most powerful (AC-1). */
  roles: RoleDefinition[];
  /**
   * Spec 0013, AC-25: the system's permission keys in display order, copied into
   * `system_permissions` by `catalog:sync`. Left out: the system has no matrix yet.
   */
  permissions?: PermissionDefinition[];
};

/** The shape of a permission key: dotted lower case words, such as `ticket.costs.view`. */
export const PERMISSION_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export type PermissionDefinition = {
  key: string;
  /** 1 to 100 characters, shown in the matrix. */
  label: string;
  /** 1 to 40 characters, the matrix section the key sits in. */
  group: string;
  /**
   * Optional, 1 to 40 characters: a smaller section inside the group, with its own switch on the
   * Roles page (the group heading then has none). In a group, every key has one or none does, and
   * the keys of one subgroup sit next to each other.
   */
  subgroup?: string;
  /** 1 to 300 characters. */
  description: string;
  /** Every role of the system, on or off. A new cell starts with this value. */
  defaults: Record<RoleCode, boolean>;
  /** Roles whose cell always equals its default: no edit changes it, the sync resets it. */
  lockedRoles?: RoleCode[];
  /** Suite spec 0024, AC-1: only a locked (admin) role may hold this key. */
  adminOnly?: boolean;
};
