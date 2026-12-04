import { NotFoundException } from '@nestjs/common';
import { ClientKind, SystemType } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma.service';
import type { ReadScope } from '../user-scope';
import { OpenWorkService, TICKET_VIEW_KEYS } from './open-work.service';
import type { VrmsOpenWork, VrmsOpenWorkClient } from './vrms-open-work.client';

// covers: suite spec 0021 AC-9 (UNAVAILABLE), AC-11 (every admin sees it, canOpen), AC-12 (VMMS and BMS not checked)

const SUITE: ReadScope = { systems: null, only: null, suite: true };
const JOB = {
  id: 't1',
  number: 'REP-1',
  plate: 'NAB 1234',
  status: 'ON_HOLD' as const,
};
const VRMS_WEB = {
  id: 'vrms',
  kind: ClientKind.CONFIDENTIAL,
  system: SystemType.VRMS,
  webAddress: 'http://localhost:8001',
  allowedRoles: null as unknown,
  appReleased: false,
  createdAt: new Date('2026-01-01'),
};

type Setup = {
  person?: { deletedAt: Date | null; roles: { system: SystemType }[] } | null;
  liveSystems?: SystemType[];
  callerRoles?: string[];
  granted?: number;
  work?: VrmsOpenWork;
  clients?: (typeof VRMS_WEB)[];
};

function setup(o: Setup = {}) {
  const liveSystems = o.liveSystems ?? [SystemType.VRMS];
  const person =
    o.person === undefined
      ? { deletedAt: null, roles: liveSystems.map((system) => ({ system })) }
      : o.person;
  const prisma = {
    user: { findFirst: jest.fn().mockResolvedValue(person) },
    userRoleAssignment: {
      findMany: jest.fn((args: { where: { userId: string } }) =>
        Promise.resolve(
          args.where.userId === 'caller'
            ? (o.callerRoles ?? []).map((role) => ({ role }))
            : liveSystems.map((system) => ({ system })),
        ),
      ),
    },
    oAuthClient: {
      findMany: jest.fn().mockResolvedValue(o.clients ?? [VRMS_WEB]),
    },
    rolePermission: { count: jest.fn().mockResolvedValue(o.granted ?? 0) },
  };
  const vrms = {
    openWork: jest
      .fn()
      .mockResolvedValue(
        o.work ?? { status: 'CHECKED', total: 1, jobs: [JOB] },
      ),
  };
  return {
    prisma,
    vrms,
    service: new OpenWorkService(
      prisma as unknown as PrismaService,
      vrms as unknown as VrmsOpenWorkClient,
    ),
  };
}

describe('OpenWorkService.forPerson', () => {
  it('lists the VRMS jobs, and marks VMMS and BMS not checked', async () => {
    const { service } = setup({
      liveSystems: [SystemType.BMS, SystemType.VRMS, SystemType.VMMS],
    });
    const { systems } = await service.forPerson('p1', SUITE, 'caller');
    expect(systems).toEqual([
      {
        system: 'VRMS',
        status: 'CHECKED',
        total: 1,
        jobs: [JOB],
        canOpen: false,
      },
      {
        system: 'VMMS',
        status: 'NOT_CHECKED',
        total: null,
        jobs: null,
        canOpen: false,
      },
      {
        system: 'BMS',
        status: 'NOT_CHECKED',
        total: null,
        jobs: null,
        canOpen: false,
      },
    ]);
  });

  it('answers UNAVAILABLE with null total and jobs when VRMS fails', async () => {
    const { service } = setup({ work: { status: 'UNAVAILABLE' } });
    const { systems } = await service.forPerson('p1', SUITE, 'caller');
    expect(systems).toEqual([
      {
        system: 'VRMS',
        status: 'UNAVAILABLE',
        total: null,
        jobs: null,
        canOpen: false,
      },
    ]);
  });

  it('never asks VRMS about someone with no live VRMS role', async () => {
    const { service, vrms } = setup({ liveSystems: [SystemType.VMMS] });
    const { systems } = await service.forPerson('p1', SUITE, 'caller');
    expect(systems.map((s) => s.system)).toEqual(['VMMS']);
    expect(vrms.openWork).not.toHaveBeenCalled();
  });

  it('answers the VRMS entry to a VMMS admin, whatever system they picked', async () => {
    const { service } = setup({
      liveSystems: [SystemType.VRMS, SystemType.VMMS],
    });
    const vmmsOnly: ReadScope = {
      systems: [SystemType.VMMS],
      only: SystemType.VMMS,
      suite: false,
    };
    const { systems } = await service.forPerson('p1', vmmsOnly, 'caller');
    expect(systems.map((s) => s.system)).toEqual(['VRMS', 'VMMS']);
  });

  it('404s for someone outside the read scope, before asking VRMS', async () => {
    const { service, vrms } = setup({ liveSystems: [SystemType.VRMS] });
    const bmsOnly: ReadScope = {
      systems: [SystemType.BMS],
      only: null,
      suite: false,
    };
    await expect(
      service.forPerson('p1', bmsOnly, 'caller'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(vrms.openWork).not.toHaveBeenCalled();
  });

  it('404s for someone erased or missing', async () => {
    const { service } = setup({ person: null });
    await expect(
      service.forPerson('p1', SUITE, 'caller'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('OpenWorkService.canOpenVrms', () => {
  it('is true for a VRMS role that opens the web app and may view tickets', async () => {
    const { service, prisma } = setup({ callerRoles: ['ADMIN'], granted: 1 });
    await expect(service.canOpenVrms('caller')).resolves.toBe(true);
    expect(prisma.rolePermission.count).toHaveBeenCalledWith({
      where: {
        system: SystemType.VRMS,
        role: { in: ['ADMIN'] },
        key: { in: TICKET_VIEW_KEYS },
        allowed: true,
        roleRef: { deletedAt: null },
      },
    });
  });

  it('is false for a VRMS role without ticket.view or ticket.view_all', async () => {
    const { service } = setup({ callerRoles: ['CLERK'], granted: 0 });
    await expect(service.canOpenVrms('caller')).resolves.toBe(false);
  });

  it('is false with no VRMS role (a suite admin, or a VMMS admin)', async () => {
    const { service, prisma } = setup({ callerRoles: [] });
    await expect(service.canOpenVrms('caller')).resolves.toBe(false);
    expect(prisma.rolePermission.count).not.toHaveBeenCalled();
  });

  it("is false when the VRMS web client doesn't admit the caller's role", async () => {
    const { service, prisma } = setup({
      callerRoles: ['MECHANIC'],
      granted: 1,
      clients: [{ ...VRMS_WEB, allowedRoles: { VRMS: ['ADMIN'] } }],
    });
    await expect(service.canOpenVrms('caller')).resolves.toBe(false);
    expect(prisma.rolePermission.count).not.toHaveBeenCalled();
  });

  it('is false when VRMS has no web client at all', async () => {
    const { service } = setup({
      callerRoles: ['ADMIN'],
      granted: 1,
      clients: [],
    });
    await expect(service.canOpenVrms('caller')).resolves.toBe(false);
  });

  it('flows into the VRMS entry', async () => {
    const { service } = setup({ callerRoles: ['ADMIN'], granted: 2 });
    const { systems } = await service.forPerson('p1', SUITE, 'caller');
    expect(systems[0].canOpen).toBe(true);
  });
});
