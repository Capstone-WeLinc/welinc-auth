import { Injectable } from '@nestjs/common';
import { SystemType } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { liveRoleWhere } from '../roles/live-roles';
import { readLauncherClients, webSystemCodes } from '../sessions/launcher';
import { assertInReadScope, type ReadScope } from '../user-scope';
import { VrmsOpenWorkClient, type OpenJob } from './vrms-open-work.client';

export type OpenWorkStatus = 'CHECKED' | 'UNAVAILABLE' | 'NOT_CHECKED';

export type OpenWorkEntry = {
  system: SystemType;
  status: OpenWorkStatus;
  /** Null unless CHECKED. */
  total: number | null;
  /** Null unless CHECKED; oldest first. */
  jobs: OpenJob[] | null;
  /** AC-11: the caller may open a job there (only VRMS can be true). */
  canOpen: boolean;
};

/** AC-11: the VRMS permissions that let someone see a repair ticket. */
export const TICKET_VIEW_KEYS = ['ticket.view', 'ticket.view_all'];

/**
 * Suite spec 0021, part B: the open jobs a person holds, read before an admin closes their
 * account. Only VRMS is asked (AC-12); one entry per system the person holds any live role in,
 * whatever system the admin picked (AC-11). Read only, and never an error for a VRMS problem.
 */
@Injectable()
export class OpenWorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vrms: VrmsOpenWorkClient,
  ) {}

  async forPerson(
    userId: string,
    scope: ReadScope,
    callerId: string,
  ): Promise<{ systems: OpenWorkEntry[] }> {
    // The People read's own 404 rule, on the same role rows the person read checks
    const user = await this.prisma.user.findFirst({
      where: { id: userId, erasedAt: null },
      select: { deletedAt: true, roles: { select: { system: true } } },
    });
    assertInReadScope(user, scope);

    const now = new Date();
    const live = await this.prisma.userRoleAssignment.findMany({
      where: { userId, ...liveRoleWhere(now) },
      select: { system: true },
    });
    const held = new Set(live.map((r) => r.system));
    const systems = Object.values(SystemType).filter((s) => held.has(s));

    return {
      systems: await Promise.all(
        systems.map((system) =>
          system === SystemType.VRMS
            ? this.vrmsEntry(userId, callerId, now)
            : Promise.resolve(notChecked(system)),
        ),
      ),
    };
  }

  private async vrmsEntry(
    userId: string,
    callerId: string,
    now: Date,
  ): Promise<OpenWorkEntry> {
    const [work, canOpen] = await Promise.all([
      this.vrms.openWork(userId),
      this.canOpenVrms(callerId, now),
    ]);
    if (work.status === 'UNAVAILABLE') {
      return {
        system: SystemType.VRMS,
        status: 'UNAVAILABLE',
        total: null,
        jobs: null,
        canOpen,
      };
    }
    return {
      system: SystemType.VRMS,
      status: 'CHECKED',
      total: work.total,
      jobs: work.jobs,
      canOpen,
    };
  }

  /**
   * AC-11: the caller holds a live VRMS role that both opens the VRMS web app (its client's
   * allowed roles, as the launcher decides) and holds ticket.view or ticket.view_all. Read per
   * request, so a permission change shows at once. A suite admin holds no VRMS role: false.
   */
  async canOpenVrms(callerId: string, now = new Date()): Promise<boolean> {
    const roles = await this.prisma.userRoleAssignment.findMany({
      where: {
        userId: callerId,
        system: SystemType.VRMS,
        ...liveRoleWhere(now),
      },
      select: { role: true },
    });
    if (roles.length === 0) return false;
    const clients = await readLauncherClients(this.prisma, [SystemType.VRMS]);
    const webRoles = roles
      .map((r) => r.role)
      .filter(
        (role) =>
          webSystemCodes([{ system: SystemType.VRMS, role }], clients).length >
          0,
      );
    if (webRoles.length === 0) return false;
    const granted = await this.prisma.rolePermission.count({
      where: {
        system: SystemType.VRMS,
        role: { in: webRoles },
        key: { in: TICKET_VIEW_KEYS },
        allowed: true,
        roleRef: { deletedAt: null },
      },
    });
    return granted > 0;
  }
}

function notChecked(system: SystemType): OpenWorkEntry {
  return {
    system,
    status: 'NOT_CHECKED',
    total: null,
    jobs: null,
    canOpen: false,
  };
}
