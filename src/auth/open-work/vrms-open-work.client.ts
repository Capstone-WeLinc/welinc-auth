import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env';
import { TokenService } from '../tokens/token.service';

/** Suite spec 0021, AC-7: welinc-auth gives VRMS at most this long, reading the answer included. */
export const VRMS_CALL_TIMEOUT_MS = 3000;

/** The statuses VRMS answers; the same four it releases when a person leaves (AC-8, AC-13). */
export const OPEN_JOB_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
] as const;
export type OpenJobStatus = (typeof OPEN_JOB_STATUSES)[number];

export type OpenJob = {
  id: string;
  number: string;
  plate: string;
  status: OpenJobStatus;
};

export type VrmsOpenWork =
  | { status: 'CHECKED'; total: number; jobs: OpenJob[] }
  | { status: 'UNAVAILABLE' };

/**
 * Where welinc-auth reaches VRMS: `VRMS_API_URL` when set (local Docker, where the localhost
 * issuer can't be reached from a container), else the issuer's origin, through the gateway's
 * `/vrms/` route, so staging needs no new setting.
 */
export function vrmsOrigin(vrmsApiUrl: string | undefined, issuer: string) {
  const base = vrmsApiUrl ?? issuer.replace(/\/auth\/?$/, '');
  return base.replace(/\/+$/, '');
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** VRMS's answer, or null when it isn't the agreed shape (a malformed answer is UNAVAILABLE). */
export function parseOpenWork(
  body: unknown,
): { total: number; jobs: OpenJob[] } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { total, jobs } = body as { total?: unknown; jobs?: unknown };
  if (!Number.isInteger(total) || (total as number) < 0) return null;
  if (!Array.isArray(jobs)) return null;
  const parsed: OpenJob[] = [];
  for (const job of jobs as unknown[]) {
    if (typeof job !== 'object' || job === null) return null;
    const { id, number, plate, status } = job as Record<string, unknown>;
    if (!isText(id) || !isText(number) || !isText(plate)) return null;
    if (!(OPEN_JOB_STATUSES as readonly unknown[]).includes(status)) {
      return null;
    }
    parsed.push({ id, number, plate, status: status as OpenJobStatus });
  }
  return { total: total as number, jobs: parsed };
}

/**
 * Suite spec 0021, AC-7 and AC-9: asks VRMS which repair jobs a person holds, with welinc-auth's
 * own service token (client `auth`, scope `work.open.read`). Never throws: a slow, failed or
 * malformed answer is logged and becomes UNAVAILABLE.
 */
@Injectable()
export class VrmsOpenWorkClient {
  private readonly logger = new Logger(VrmsOpenWorkClient.name);
  private readonly origin: string;

  constructor(
    private readonly tokens: TokenService,
    config: ConfigService<Env, true>,
  ) {
    this.origin = vrmsOrigin(
      config.get('VRMS_API_URL', { infer: true }),
      config.get('AUTH_ISSUER', { infer: true }),
    );
  }

  async openWork(userId: string): Promise<VrmsOpenWork> {
    const url = `${this.origin}/vrms/integrations/auth/people/${encodeURIComponent(userId)}/open-work`;
    try {
      const { token } = await this.tokens.signServiceToken({
        clientId: 'auth',
        aud: 'VRMS',
        scopes: ['work.open.read'],
      });
      const response = await fetch(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(VRMS_CALL_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.logger.warn(`VRMS open work answered ${response.status}`);
        return { status: 'UNAVAILABLE' };
      }
      const parsed = parseOpenWork(await response.json());
      if (!parsed) {
        this.logger.warn('VRMS open work answered an unexpected shape');
        return { status: 'UNAVAILABLE' };
      }
      return { status: 'CHECKED', ...parsed };
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'unknown error';
      this.logger.warn(`VRMS open work failed: ${reason}`);
      return { status: 'UNAVAILABLE' };
    }
  }
}
