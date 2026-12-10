import { describe, expect, it } from '@jest/globals';
import {
  cellCeilingStatus,
  cellsAboveCeiling,
  effectiveCeiling,
  type CeilingPermission,
  type CeilingRole,
} from './role-ceiling';

// Suite spec 0024: unit tests for every branch of role-ceiling.ts.

const ADMIN: CeilingRole = { code: 'ADMIN', ceiling: 'locked' };
const CHIEF: CeilingRole = { code: 'CHIEF_MECHANIC', ceiling: 'level' };
const MECHANIC: CeilingRole = { code: 'MECHANIC', ceiling: 'defaults' };
const CUSTOM: CeilingRole = { code: 'C_LEAD', ceiling: 'level' };
const NULL_CEILING: CeilingRole = { code: 'OTHER', ceiling: null };

const perms: Record<string, CeilingPermission> = {
  aiUse: {
    key: 'ai.use',
    adminOnly: false,
    lockedRoles: [],
    defaultRoles: ['ADMIN', 'CHIEF_MECHANIC', 'MECHANIC'],
  },
  costsView: {
    key: 'ticket.costs.view',
    adminOnly: false,
    lockedRoles: [],
    defaultRoles: ['ADMIN', 'CHIEF_MECHANIC'],
  },
  ticketWork: {
    key: 'ticket.work',
    adminOnly: false,
    lockedRoles: [],
    defaultRoles: ['CHIEF_MECHANIC', 'MECHANIC'],
  },
  removeAny: {
    key: 'ticket.files.remove_any',
    adminOnly: false,
    lockedRoles: ['MECHANIC'],
    defaultRoles: ['ADMIN', 'CHIEF_MECHANIC'],
  },
  settingsManage: {
    key: 'settings.manage',
    adminOnly: true,
    lockedRoles: ['ADMIN'],
    defaultRoles: ['ADMIN'],
  },
  auditView: {
    key: 'audit.view',
    adminOnly: true,
    lockedRoles: [],
    defaultRoles: ['ADMIN'],
  },
};

describe('effectiveCeiling (AC-2)', () => {
  it('defaults to locked for isSystemAdmin and level for others', () => {
    expect(effectiveCeiling({ isSystemAdmin: true })).toBe('locked');
    expect(effectiveCeiling({ isSystemAdmin: false })).toBe('level');
    expect(effectiveCeiling({})).toBe('level');
  });

  it('keeps an explicit ceiling', () => {
    expect(effectiveCeiling({ ceiling: 'defaults' })).toBe('defaults');
    expect(effectiveCeiling({ ceiling: 'level' })).toBe('level');
    expect(effectiveCeiling({ isSystemAdmin: true, ceiling: 'level' })).toBe(
      'level',
    );
  });
});

describe('cellCeilingStatus', () => {
  it('blocks every cell as LOCKED on a locked role', () => {
    for (const p of Object.values(perms)) {
      expect(cellCeilingStatus(ADMIN, p)).toBe('LOCKED');
    }
  });

  it('blocks a lockedRoles cell as LOCKED before adminOnly or defaults checks', () => {
    expect(cellCeilingStatus(MECHANIC, perms.removeAny)).toBe('LOCKED');
    expect(
      cellCeilingStatus(CHIEF, {
        ...perms.auditView,
        lockedRoles: ['CHIEF_MECHANIC'],
      }),
    ).toBe('LOCKED');
  });

  it('blocks an adminOnly key as ADMIN_ONLY on every non-locked role', () => {
    expect(cellCeilingStatus(CHIEF, perms.settingsManage)).toBe('ADMIN_ONLY');
    expect(cellCeilingStatus(CHIEF, perms.auditView)).toBe('ADMIN_ONLY');
    expect(cellCeilingStatus(MECHANIC, perms.auditView)).toBe('ADMIN_ONLY');
    expect(cellCeilingStatus(CUSTOM, perms.auditView)).toBe('ADMIN_ONLY');
    expect(cellCeilingStatus(NULL_CEILING, perms.auditView)).toBe('ADMIN_ONLY');
  });

  it('blocks a default-off key as NOT_IN_ROLE on a defaults role, and leaves default-on free', () => {
    expect(cellCeilingStatus(MECHANIC, perms.costsView)).toBe('NOT_IN_ROLE');
    expect(cellCeilingStatus(MECHANIC, perms.aiUse)).toBe('free');
    expect(cellCeilingStatus(MECHANIC, perms.ticketWork)).toBe('free');
  });

  it('leaves non-adminOnly unlocked keys free on level and null-ceiling roles', () => {
    expect(cellCeilingStatus(CHIEF, perms.costsView)).toBe('free');
    expect(cellCeilingStatus(CHIEF, perms.removeAny)).toBe('free');
    expect(cellCeilingStatus(CUSTOM, perms.costsView)).toBe('free');
    expect(cellCeilingStatus(NULL_CEILING, perms.costsView)).toBe('free');
  });
});

describe('cellsAboveCeiling', () => {
  const allRoles = [ADMIN, CHIEF, MECHANIC, CUSTOM];
  const allPerms = Object.values(perms);

  it('lists on cells that sit above ceiling and ignores off, allowed, or unknown cells', () => {
    const result = cellsAboveCeiling(allRoles, allPerms, [
      // Above ceiling
      { role: 'MECHANIC', key: 'ticket.costs.view', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'settings.manage', allowed: true },
      { role: 'C_LEAD', key: 'audit.view', allowed: true },
      { role: 'MECHANIC', key: 'ticket.files.remove_any', allowed: true },
      { role: 'ADMIN', key: 'ticket.work', allowed: true },
      // Within ceiling
      { role: 'ADMIN', key: 'settings.manage', allowed: true },
      { role: 'CHIEF_MECHANIC', key: 'ticket.costs.view', allowed: true },
      { role: 'MECHANIC', key: 'ai.use', allowed: true },
      { role: 'C_LEAD', key: 'ticket.costs.view', allowed: true },
      // Already off
      { role: 'MECHANIC', key: 'audit.view', allowed: false },
      { role: 'CHIEF_MECHANIC', key: 'audit.view', allowed: false },
      // Unknown role or key
      { role: 'GONE', key: 'audit.view', allowed: true },
      { role: 'MECHANIC', key: 'gone.key', allowed: true },
    ]);

    expect(result).toEqual([
      { role: 'MECHANIC', key: 'ticket.costs.view', reason: 'NOT_IN_ROLE' },
      { role: 'CHIEF_MECHANIC', key: 'settings.manage', reason: 'ADMIN_ONLY' },
      { role: 'C_LEAD', key: 'audit.view', reason: 'ADMIN_ONLY' },
      { role: 'MECHANIC', key: 'ticket.files.remove_any', reason: 'LOCKED' },
      { role: 'ADMIN', key: 'ticket.work', reason: 'LOCKED' },
    ]);
  });
});
