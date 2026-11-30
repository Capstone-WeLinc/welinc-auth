import {
  AccountEventType,
  DeletionRequestStatus,
  Prisma,
  SessionEndReason,
  SessionKind,
  SystemType,
  TemporaryGrantEnd,
} from '@prisma/client';

import {
  SignInFailReason,
  TYPE_CATEGORY,
} from '../../src/auth/events/event-types';
import { deviceLabel } from '../../src/auth/sessions/device-label';
import { roleChanges } from '../../src/auth/user-changes';
import { SEED_CUSTOM_ROLES } from './custom-roles.seed';
import type { ManifestPerson } from './manifest';
import {
  atManila,
  DAY_MS,
  manilaMidnight,
  manilaWeekday,
  Rng,
  seedUuid,
} from './seed-ids';

// VRMS spec 0032, AC-19 to AC-21: a year of auth history for the seed people, planned as plain
// rows with no database, so a test can check the shape and the same seed gives the same rows.
// The writer (`history.seed.ts`) clears the seed id space first, then inserts these.

/** Days of history. Inside ACCOUNT_EVENT_RETENTION_DAYS (365), so the sweep keeps all of it. */
export const WINDOW_DAYS = 364;
/** Seed ids per person for account events: the reset enumerates `0..EVENT_CAP-1` (AC-22). */
export const EVENT_CAP = 1500;
/** Fixed key ranges for the other seeded tables, enumerated the same way. */
export const LIVE_SESSION_CAP = 20;
export const DELETION_CAP = 20;
export const GRANT_CAP = 20;

export type SessionLengths = {
  webIdleMinutes: number;
  webMaxHours: number;
  mobileIdleDays: number;
};

export type GeoLookup = (ip: string | null) => {
  country: string | null;
  network: string | null;
  asn: number | null;
};

export type HistoryInput = {
  now: Date;
  seed: number;
  /** The people this run seeded (staging leaves out the state people) */
  people: ManifestPerson[];
  lengths: SessionLengths;
  geo: GeoLookup;
  /** `users.locked_at` of the locked seed people after the people step */
  lockedAt: Map<string, Date>;
  /** The OAuth clients that exist, so no session points at a missing one */
  clients: Set<string>;
};

export type HistoryPlan = {
  events: Prisma.AccountEventCreateManyInput[];
  sessions: Prisma.SessionCreateManyInput[];
  /** Hashes only; the bytes behind them are thrown away (AC-21) */
  refreshTokens: Prisma.RefreshTokenCreateManyInput[];
  deletionRequests: Prisma.AccountDeletionRequestCreateManyInput[];
  grants: Prisma.TemporaryGrantCreateManyInput[];
  /** The `user_roles` row of each live grant */
  grantRoles: Prisma.UserRoleAssignmentCreateManyInput[];
  skipped: string[];
};

// ---------------------------------------------------------------------------------------------
// Devices and networks: a short fixed list (spec 0032, Value sourcing)

const UA = {
  windowsChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  windowsEdge:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.81 Mobile Safari/537.36',
  androidChromeRedmi:
    'Mozilla/5.0 (Linux; Android 13; 23108RN04Y) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.107 Mobile Safari/537.36',
  bmsApp: 'okhttp/4.12.0',
};
const PHONES = [
  'Samsung Galaxy A15',
  'Xiaomi Redmi 13C',
  'vivo Y17s',
  'OPPO A18',
  'realme C55',
  'Samsung Galaxy A05s',
];
/** The office's fixed broadband lines (Marikina, Sta. Rosa, Pulilan) */
const OFFICE_IPS = ['112.198.73.18', '122.55.14.201', '180.190.38.77'];
/** Mobile data blocks of the two big Philippine networks */
const MOBILE_NETS = ['175.176', '110.54', '49.145', '112.207'];

type Device = {
  kind: SessionKind;
  userAgent: string;
  deviceName: string | null;
  label: string;
};

function webDevice(userAgent: string): Device {
  return {
    kind: SessionKind.WEB,
    userAgent,
    deviceName: null,
    label: deviceLabel({ kind: 'WEB', userAgent, deviceName: null }),
  };
}

function appDevice(deviceName: string): Device {
  return {
    kind: SessionKind.MOBILE,
    userAgent: UA.bmsApp,
    deviceName,
    label: deviceName,
  };
}

// ---------------------------------------------------------------------------------------------
// Who signs in how (AC-20)

type Pattern = 'office' | 'phone' | 'app';

type Profile = {
  person: ManifestPerson;
  pattern: Pattern;
  /** Chance of a sign in on a Monday to Friday, and on a Saturday */
  weekday: number;
  saturday: number;
  /** For `app`: days between sign ins (the session idles out after mobileIdleDays) */
  gap: [number, number];
  systems: SystemType[];
  device: Device;
  ip: () => string;
  /** History runs from this many days ago to this many days ago */
  from: number;
  to: number;
};

const ROLE_SYSTEMS = (p: ManifestPerson) =>
  [...new Set(p.roles.map((r) => r.system as SystemType))].sort();

const CLIENT_OF: Record<SystemType, string> = {
  [SystemType.VRMS]: 'vrms',
  [SystemType.VMMS]: 'vmms',
  [SystemType.BMS]: 'bms',
};

/** People not signed in for over 30 days, so People shows its Inactive group (AC-20). */
const INACTIVE_EMAILS: Record<string, number> = {
  'vmms.chief4@welinc.com': 47,
  'vmms.chief5@welinc.com': 73,
};

const isDriver = (p: ManifestPerson) =>
  p.roles.some((r) => r.system === 'BMS' && r.role === 'DRIVER');

// ---------------------------------------------------------------------------------------------

class EventLog {
  readonly rows: Prisma.AccountEventCreateManyInput[] = [];
  private readonly count = new Map<string, number>();

  constructor(private readonly geo: GeoLookup) {}

  add(
    at: Date,
    e: {
      userId: string;
      type: AccountEventType;
      actorId?: string | null;
      reason?: string | null;
      system?: SystemType | null;
      sessionId?: string | null;
      clientId?: string | null;
      field?: string | null;
      oldValue?: string | null;
      newValue?: string | null;
      attemptsLeft?: number | null;
      ip?: string | null;
      device?: string | null;
      userAgent?: string | null;
    },
  ): void {
    const n = this.count.get(e.userId) ?? 0;
    if (n >= EVENT_CAP) {
      throw new Error(
        `More than ${EVENT_CAP} seed events for ${e.userId}; raise EVENT_CAP`,
      );
    }
    this.count.set(e.userId, n + 1);
    const ip = e.ip ?? null;
    this.rows.push({
      id: seedUuid(`account-event:${e.userId}:${n}`),
      userId: e.userId,
      actorId: e.actorId ?? null,
      category: TYPE_CATEGORY[e.type],
      type: e.type,
      reason: e.reason ?? null,
      system: e.system ?? null,
      sessionId: e.sessionId ?? null,
      clientId: e.clientId ?? null,
      field: e.field ?? null,
      oldValue: e.oldValue ?? null,
      newValue: e.newValue ?? null,
      attemptsLeft: e.attemptsLeft ?? null,
      ip,
      device: e.device ?? null,
      userAgent: e.userAgent ?? null,
      ...this.geo(ip),
      createdAt: at,
    });
  }
}

const minutes = (m: number) => m * 60_000;

function byEmail(
  people: ManifestPerson[],
  email: string,
): ManifestPerson | undefined {
  return people.find((p) => p.email === email);
}

export function planHistory(input: HistoryInput): HistoryPlan {
  const { now, people, lengths } = input;
  const rng = new Rng(input.seed ^ 0x5eed);
  const log = new EventLog(input.geo);
  const skipped: string[] = [];
  const today = manilaMidnight(now);
  const usable = people.filter(
    (p) => p.state === 'active' || p.state === 'locked',
  );
  const sorted = [...people].sort((a, b) => a.id.localeCompare(b.id));

  const vrmsAdmin = byEmail(people, 'vrms.admin@welinc.com');
  const bmsAdmin = byEmail(people, 'bms.admin@welinc.com');
  const suiteAdmin = people.find((p) => p.suiteAdmin === true);

  // New hires holding a seed custom role joined a few days after the role was made
  const joined = new Map<string, number>();
  for (const role of SEED_CUSTOM_ROLES) {
    const members = sorted.filter((p) =>
      p.roles.some((r) => r.system === role.system && r.role === role.code),
    );
    members.forEach((p, i) =>
      joined.set(p.id, role.createdDaysAgo - 3 - i * 2),
    );
  }

  // ---- live sessions (AC-21): picked first, so each person's history ends before theirs
  const drivers = sorted.filter((p) => p.state === 'active' && isDriver(p));
  const liveWeb = [
    'suite.admin@welinc.com',
    'vrms.admin@welinc.com',
    'bms.ops@welinc.com',
    'vmms.ops@welinc.com',
    'mech.juan@welinc.com',
    'mech.pedro@welinc.com',
  ]
    .map((email) => byEmail(usable, email))
    .filter((p): p is ManifestPerson => p !== undefined);
  const liveApp = drivers.slice(0, 2);
  const liveStart = new Map<string, Date>();

  // ---- profiles
  const profiles: Profile[] = [];
  const helpers = sorted.filter(
    (p) => p.group === 'helper' && p.state === 'active',
  );
  const inactiveDays = new Map<string, number>(
    Object.entries(INACTIVE_EMAILS).flatMap(([email, days]) => {
      const p = byEmail(people, email);
      return p ? [[p.id, days] as [string, number]] : [];
    }),
  );
  // A few field crew who stopped using the app: three helpers, the last driver, the last bulk mechanic
  [helpers[5], helpers[19], helpers[33]].forEach((p, i) => {
    if (p) inactiveDays.set(p.id, [38, 55, 91][i]);
  });
  const lastDriver = drivers[drivers.length - 1];
  if (lastDriver && !liveApp.includes(lastDriver))
    inactiveDays.set(lastDriver.id, 44);
  const bulk = sorted.filter((p) => p.group === 'bulk' && p.state === 'active');
  if (bulk.length > 0) inactiveDays.set(bulk[bulk.length - 1].id, 62);

  for (const person of sorted) {
    if (person.state === 'unverified' || person.state === 'deleted') continue;
    const systems = ROLE_SYSTEMS(person);
    const office = OFFICE_IPS[rng.int(0, OFFICE_IPS.length - 1)];
    const net = MOBILE_NETS[rng.int(0, MOBILE_NETS.length - 1)];
    const mobileIp = () => `${net}.${rng.int(0, 255)}.${rng.int(1, 254)}`;
    const base = {
      person,
      systems,
      from: Math.min(WINDOW_DAYS, joined.get(person.id) ?? WINDOW_DAYS),
      to: inactiveDays.get(person.id) ?? 0,
      gap: [0, 0] as [number, number],
    };
    if (person.state === 'deactivated') base.to = 61;

    if (person.group === 'driver' || person.group === 'helper') {
      const driver = isDriver(person);
      profiles.push({
        ...base,
        pattern: 'app',
        weekday: 0,
        saturday: 0,
        gap: driver ? [8, 16] : [10, 28],
        device: appDevice(PHONES[rng.int(0, PHONES.length - 1)]),
        ip: mobileIp,
      });
    } else if (
      person.group === 'mechanic' ||
      person.group === 'bulk' ||
      person.group === 'state'
    ) {
      // Mechanics open VRMS on their phone at the start of each shift; bulk crew less often
      const regular = person.group !== 'bulk';
      profiles.push({
        ...base,
        pattern: 'phone',
        weekday: regular ? 0.82 : 0.5,
        saturday: regular ? 0.7 : 0.4,
        device: webDevice(
          rng.chance(0.6) ? UA.androidChrome : UA.androidChromeRedmi,
        ),
        ip: mobileIp,
      });
    } else {
      // Office staff and the multi system people, on the office laptops most workdays
      profiles.push({
        ...base,
        pattern: 'office',
        weekday: 0.88,
        saturday: person.roles.some(
          (r) => r.role === 'CHIEF_MECHANIC' || r.role === 'OPERATIONS',
        )
          ? 0.45
          : 0.12,
        device: webDevice(rng.chance(0.75) ? UA.windowsChrome : UA.windowsEdge),
        ip: () => office,
      });
    }
  }

  const sessions: Prisma.SessionCreateManyInput[] = [];
  const refreshTokens: Prisma.RefreshTokenCreateManyInput[] = [];
  let liveIndex = 0;
  const profileOf = new Map(profiles.map((p) => [p.person.id, p]));

  const openLive = (person: ManifestPerson, mobile: boolean) => {
    const profile = profileOf.get(person.id);
    if (!profile) return;
    const loginClient = mobile ? 'bms-mobile' : 'portal';
    const systems = mobile ? [SystemType.BMS] : profile.systems;
    const tokenClients = mobile
      ? ['bms-mobile']
      : systems.map((s) => CLIENT_OF[s]);
    const missing = [loginClient, ...tokenClients].filter(
      (c) => !input.clients.has(c),
    );
    if (missing.length > 0) {
      skipped.push(
        `live session for ${person.email}: no client ${missing.join(', ')}`,
      );
      return;
    }
    const i = liveIndex++;
    const id = seedUuid(`session:live:${i}`);
    const created = mobile
      ? new Date(now.getTime() - minutes(rng.int(26, 96) * 60))
      : new Date(now.getTime() - minutes(rng.int(55, 300)));
    const idleMs = mobile
      ? lengths.mobileIdleDays * DAY_MS
      : lengths.webIdleMinutes * 60_000;
    // Within the last hours, and always live at the run (AC-21)
    const quiet = mobile
      ? minutes(rng.int(10, 180))
      : Math.floor(idleMs * (0.1 + 0.6 * rng.next()));
    const lastActivity = new Date(
      Math.max(created.getTime(), now.getTime() - quiet),
    );
    const ip = profile.ip();
    sessions.push({
      id,
      userId: person.id,
      kind:
        profile.device.kind === SessionKind.MOBILE || mobile
          ? SessionKind.MOBILE
          : SessionKind.WEB,
      loginClientId: loginClient,
      deviceName: profile.device.deviceName,
      userAgent: profile.device.userAgent,
      createdIp: ip,
      lastSeenIp: ip,
      ssoHandleHash: null,
      audiences: systems,
      createdAt: created,
      lastActivityAt: lastActivity,
      idleExpiresAt: new Date(lastActivity.getTime() + idleMs),
      absoluteExpiresAt: mobile
        ? null
        : new Date(created.getTime() + lengths.webMaxHours * 3_600_000),
    });
    tokenClients.forEach((clientId, k) => {
      refreshTokens.push({
        id: seedUuid(`refresh-token:live:${i}:${k}`),
        sessionId: id,
        clientId,
        // Replaced by a hash of fresh random bytes in the writer, never kept
        tokenHash: '',
        createdAt: lastActivity,
      });
    });
    const meta = {
      ip,
      device: profile.device.label,
      userAgent: profile.device.userAgent,
    };
    log.add(created, {
      userId: person.id,
      actorId: person.id,
      type: AccountEventType.SIGNED_IN,
      sessionId: id,
      clientId: loginClient,
      ...meta,
    });
    systems.forEach((system, k) =>
      log.add(new Date(created.getTime() + minutes(1 + k * 3)), {
        userId: person.id,
        actorId: person.id,
        type: AccountEventType.SYSTEM_OPENED,
        system,
        sessionId: id,
        clientId: mobile ? loginClient : CLIENT_OF[system],
        ...meta,
      }),
    );
    liveStart.set(person.id, created);
  };
  for (const p of liveWeb) openLive(p, false);
  for (const p of liveApp) openLive(p, true);

  // ---- daily history
  for (const profile of profiles) {
    const { person } = profile;
    const live = liveStart.get(person.id);
    // A live web session is today's; a live app session means no sign in for mobileIdleDays
    const stop = live
      ? profile.pattern === 'app'
        ? new Date(live.getTime() - (lengths.mobileIdleDays + 1) * DAY_MS)
        : manilaMidnight(live)
      : now;
    let pastIndex = 0;
    const sessionKey = () =>
      seedUuid(`past-session:${person.id}:${pastIndex++}`);
    const meta = () => ({
      ip: profile.ip(),
      device: profile.device.label,
      userAgent: profile.device.userAgent,
    });

    if (profile.pattern === 'app') {
      let day = profile.from - rng.int(0, profile.gap[1]);
      let previous: { sid: string; at: Date; ip: string } | null = null;
      while (day >= profile.to) {
        const signIn = atManila(
          new Date(today.getTime() - day * DAY_MS),
          rng.int(5 * 60, 7 * 60 + 30),
        );
        if (signIn >= stop || signIn >= now) break;
        if (previous) {
          // The last session idled out after mobileIdleDays without use
          const end = new Date(
            signIn.getTime() - minutes(rng.int(60, 36 * 60)),
          );
          if (end > previous.at) {
            log.add(end, {
              userId: person.id,
              type: AccountEventType.SESSION_ENDED,
              reason: SessionEndReason.IDLE,
              sessionId: previous.sid,
              clientId: 'bms-mobile',
              device: profile.device.label,
              userAgent: profile.device.userAgent,
            });
          }
        }
        const sid = sessionKey();
        const m = meta();
        log.add(signIn, {
          userId: person.id,
          actorId: person.id,
          type: AccountEventType.SIGNED_IN,
          sessionId: sid,
          clientId: 'bms-mobile',
          ...m,
        });
        log.add(new Date(signIn.getTime() + 2_000), {
          userId: person.id,
          actorId: person.id,
          type: AccountEventType.SYSTEM_OPENED,
          system: SystemType.BMS,
          sessionId: sid,
          clientId: 'bms-mobile',
          ...m,
        });
        previous = { sid, at: signIn, ip: m.ip };
        day -= rng.int(profile.gap[0], profile.gap[1]);
      }
      continue;
    }

    for (let day = profile.from; day >= profile.to; day--) {
      const midnight = new Date(today.getTime() - day * DAY_MS);
      const weekday = manilaWeekday(midnight);
      if (weekday === 0) continue;
      const p = weekday === 6 ? profile.saturday : profile.weekday;
      if (!rng.chance(p)) continue;
      const signIn = atManila(
        midnight,
        profile.pattern === 'phone'
          ? rng.int(7 * 60 + 5, 7 * 60 + 50)
          : rng.int(7 * 60 + 40, 9 * 60 + 20),
      );
      if (signIn >= stop || signIn >= now) continue;
      const sid = sessionKey();
      const m = meta();
      if (profile.pattern === 'office' && rng.chance(0.03)) {
        // A mistyped password, then the right one
        log.add(new Date(signIn.getTime() - 40_000), {
          userId: person.id,
          type: AccountEventType.SIGN_IN_FAILED,
          reason: SignInFailReason.WRONG_PASSWORD,
          attemptsLeft: 4,
          ...m,
        });
      }
      log.add(signIn, {
        userId: person.id,
        actorId: person.id,
        type: AccountEventType.SIGNED_IN,
        sessionId: sid,
        clientId: 'portal',
        ...m,
      });
      profile.systems.forEach((system, k) =>
        log.add(new Date(signIn.getTime() + minutes(1 + k * rng.int(2, 25))), {
          userId: person.id,
          actorId: person.id,
          type: AccountEventType.SYSTEM_OPENED,
          system,
          sessionId: sid,
          clientId: CLIENT_OF[system],
          ...m,
        }),
      );
      // The day ends with a sign out, or the session idles out after the last click
      const lastClick = atManila(midnight, rng.int(16 * 60 + 15, 17 * 60 + 40));
      const signOut = profile.pattern === 'office' && rng.chance(0.35);
      const end = signOut
        ? lastClick
        : new Date(lastClick.getTime() + lengths.webIdleMinutes * 60_000);
      const capped = new Date(
        Math.min(
          end.getTime(),
          signIn.getTime() + lengths.webMaxHours * 3_600_000,
        ),
      );
      if (capped >= now) continue;
      log.add(capped, {
        userId: person.id,
        actorId: signOut ? person.id : null,
        type: signOut
          ? AccountEventType.SIGNED_OUT
          : AccountEventType.SESSION_ENDED,
        reason: signOut
          ? SessionEndReason.LOGOUT
          : capped < end
            ? SessionEndReason.MAX_AGE
            : SessionEndReason.IDLE,
        sessionId: sid,
        clientId: 'portal',
        ...(signOut ? { ip: m.ip } : {}),
        device: profile.device.label,
        userAgent: profile.device.userAgent,
      });
    }

    // A password change once in the year for some office staff
    if (profile.pattern === 'office' && rng.chance(0.15)) {
      const day = rng.int(Math.max(profile.to, 1), profile.from);
      log.add(
        atManila(
          new Date(today.getTime() - day * DAY_MS),
          rng.int(9 * 60, 11 * 60),
        ),
        {
          userId: person.id,
          actorId: person.id,
          type: AccountEventType.PASSWORD_CHANGED,
          ...meta(),
        },
      );
    }
  }

  // ---- account events: the new hires, the locked and the deactivated account
  if (vrmsAdmin) {
    const adminMeta = {
      ip: OFFICE_IPS[0],
      device: 'Chrome on Windows',
      userAgent: UA.windowsChrome,
    };
    for (const [userId, days] of joined) {
      const person = people.find((p) => p.id === userId);
      if (!person) continue;
      const at = atManila(
        new Date(today.getTime() - (days + 1) * DAY_MS),
        10 * 60 + rng.int(0, 90),
      );
      const actor = {
        id: vrmsAdmin.id,
        email: vrmsAdmin.email,
        meta: adminMeta,
      };
      log.add(at, {
        userId,
        actorId: vrmsAdmin.id,
        type: AccountEventType.CREATED,
        ...adminMeta,
      });
      for (const e of roleChanges(
        userId,
        actor,
        [],
        person.roles.map((r) => ({
          system: r.system as SystemType,
          role: r.role,
        })),
      )) {
        log.add(new Date(at.getTime() + 1_000), {
          userId,
          actorId: vrmsAdmin.id,
          type: e.type,
          field: e.field,
          oldValue: e.oldValue,
          newValue: e.newValue,
          system: e.system,
          ...adminMeta,
        });
      }
    }
    for (const person of people.filter((p) => p.state === 'deactivated')) {
      const at = atManila(
        new Date(today.getTime() - 60 * DAY_MS),
        14 * 60 + 10,
      );
      log.add(at, {
        userId: person.id,
        actorId: vrmsAdmin.id,
        type: AccountEventType.DEACTIVATED,
        ...adminMeta,
      });
    }
  }
  for (const person of people.filter((p) => p.state === 'locked')) {
    const lockedAt = input.lockedAt.get(person.id);
    if (!lockedAt) continue;
    const m = {
      ip: `${MOBILE_NETS[0]}.18.203`,
      device: 'Chrome on Android',
      userAgent: UA.androidChrome,
    };
    for (let k = 0; k < 4; k++) {
      log.add(new Date(lockedAt.getTime() - (4 - k) * 35_000), {
        userId: person.id,
        type: AccountEventType.SIGN_IN_FAILED,
        reason: SignInFailReason.WRONG_PASSWORD,
        attemptsLeft: 4 - k,
        ...m,
      });
    }
    log.add(lockedAt, {
      userId: person.id,
      type: AccountEventType.LOCKED_OUT,
      ...m,
    });
  }

  // ---- deletion requests (AC-19): two pending, two rejected, one cancelled
  const deletionRequests: Prisma.AccountDeletionRequestCreateManyInput[] = [];
  const helper = (i: number) =>
    helpers.filter((h) => !inactiveDays.has(h.id))[i];
  const requests: {
    person: ManifestPerson | undefined;
    daysAgo: number;
    reason: string;
    decision?: {
      by: ManifestPerson | undefined;
      system: SystemType;
      afterHours: number;
      note: string;
    };
    cancelAfterHours?: number;
  }[] = [
    {
      person: helper(7),
      daysAgo: 2,
      reason:
        "I'm moving back to Iloilo next month and won't be working for WeLinc anymore.",
    },
    {
      person: byEmail(usable, 'bms.cs4@welinc.com'),
      daysAgo: 5,
      reason:
        'My last day is on the 15th. Please remove my account after my handover.',
    },
    {
      person: bulk[3],
      daysAgo: 150,
      reason: 'I am resigning at the end of the month.',
      decision: {
        by: vrmsAdmin,
        system: SystemType.VRMS,
        afterHours: 20,
        note: 'You still have open repair tickets. Ask again after you hand them over to your chief.',
      },
    },
    {
      person: drivers[10],
      daysAgo: 96,
      reason: 'Please delete my account, I found another job.',
      decision: {
        by: bmsAdmin,
        system: SystemType.BMS,
        afterHours: 26,
        note: 'Driver accounts stay open while trip records are under audit. HR will close it once you are cleared.',
      },
    },
    {
      person: helper(20),
      daysAgo: 61,
      reason: 'I want to stop using the app.',
      cancelAfterHours: 30,
    },
  ];
  requests.forEach((r, i) => {
    if (!r.person) {
      skipped.push(`deletion request ${i + 1}: its person isn't in this seed`);
      return;
    }
    const requestedAt = atManila(
      new Date(today.getTime() - r.daysAgo * DAY_MS),
      rng.int(18 * 60, 21 * 60),
    );
    const id = seedUuid(`deletion-request:${i}`);
    const profile = profileOf.get(r.person.id);
    const m = profile
      ? {
          ip: profile.ip(),
          device: profile.device.label,
          userAgent: profile.device.userAgent,
        }
      : {};
    log.add(requestedAt, {
      userId: r.person.id,
      actorId: r.person.id,
      type: AccountEventType.DELETION_REQUESTED,
      ...m,
    });
    const row: Prisma.AccountDeletionRequestCreateManyInput = {
      id,
      userId: r.person.id,
      status: DeletionRequestStatus.PENDING,
      reason: r.reason,
      requestedAt,
    };
    if (r.decision?.by) {
      const decidedAt = new Date(
        requestedAt.getTime() + r.decision.afterHours * 3_600_000,
      );
      Object.assign(row, {
        status: DeletionRequestStatus.REJECTED,
        decidedById: r.decision.by.id,
        decidedSystem: r.decision.system,
        decidedAt,
        decisionNote: r.decision.note,
      });
      log.add(decidedAt, {
        userId: r.person.id,
        actorId: r.decision.by.id,
        type: AccountEventType.DELETION_REJECTED,
        system: r.decision.system,
        ip: OFFICE_IPS[0],
        device: 'Chrome on Windows',
        userAgent: UA.windowsChrome,
      });
    } else if (r.cancelAfterHours) {
      const cancelledAt = new Date(
        requestedAt.getTime() + r.cancelAfterHours * 3_600_000,
      );
      Object.assign(row, {
        status: DeletionRequestStatus.CANCELLED,
        cancelledAt,
      });
      log.add(cancelledAt, {
        userId: r.person.id,
        actorId: r.person.id,
        type: AccountEventType.DELETION_CANCELLED,
        ...m,
      });
    }
    deletionRequests.push(row);
  });

  // ---- temporary grants (AC-19): the suite admin's own, 1 to 8 hours; four ended, two live
  const grants: Prisma.TemporaryGrantCreateManyInput[] = [];
  const grantRoles: Prisma.UserRoleAssignmentCreateManyInput[] = [];
  if (suiteAdmin) {
    const plan: {
      system: SystemType;
      role: string;
      reason: string;
      startDaysAgo: number | null;
      startMinutesAgo?: number;
      hours: number;
      endedEarlyAfter?: number;
    }[] = [
      {
        system: SystemType.VRMS,
        role: 'ADMIN',
        reason:
          'Covering VRMS cost approvals while the VRMS admin is on leave.',
        startDaysAgo: 268,
        hours: 4,
      },
      {
        system: SystemType.BMS,
        role: 'OPERATIONS',
        reason: 'Checking a double booked trip a dispatcher reported.',
        startDaysAgo: 177,
        hours: 3,
        endedEarlyAfter: 85,
      },
      {
        system: SystemType.VMMS,
        role: 'ADMIN',
        reason: 'Quarterly preventive maintenance review with the VMMS team.',
        startDaysAgo: 88,
        hours: 8,
      },
      {
        system: SystemType.VRMS,
        role: 'CHIEF_MECHANIC',
        reason:
          "Reassigning Pulilan tickets while the garage's chief was out sick.",
        startDaysAgo: 33,
        hours: 2,
        endedEarlyAfter: 50,
      },
      {
        system: SystemType.VRMS,
        role: 'ADMIN',
        reason: 'Preparing the repair reports for the management review.',
        startDaysAgo: null,
        startMinutesAgo: 55,
        hours: 8,
      },
      {
        system: SystemType.BMS,
        role: 'ADMIN',
        reason: "Reviewing this week's bookings with the BMS admin.",
        startDaysAgo: null,
        startMinutesAgo: 20,
        hours: 8,
      },
    ];
    const profile = profileOf.get(suiteAdmin.id);
    const m = profile
      ? {
          ip: profile.ip(),
          device: profile.device.label,
          userAgent: profile.device.userAgent,
        }
      : {};
    plan.forEach((g, i) => {
      const startedAt =
        g.startDaysAgo === null
          ? new Date(now.getTime() - minutes(g.startMinutesAgo ?? 30))
          : atManila(
              new Date(today.getTime() - g.startDaysAgo * DAY_MS),
              rng.int(8 * 60, 14 * 60),
            );
      const expiresAt = new Date(startedAt.getTime() + g.hours * 3_600_000);
      const id = seedUuid(`temporary-grant:${i}`);
      const live = expiresAt > now && g.endedEarlyAfter === undefined;
      const endedAt = live
        ? null
        : g.endedEarlyAfter !== undefined
          ? new Date(startedAt.getTime() + minutes(g.endedEarlyAfter))
          : expiresAt;
      const endReason = live
        ? null
        : g.endedEarlyAfter !== undefined
          ? TemporaryGrantEnd.ENDED_EARLY
          : TemporaryGrantEnd.EXPIRED;
      grants.push({
        id,
        userId: suiteAdmin.id,
        system: g.system,
        role: g.role,
        reason: g.reason,
        startedAt,
        expiresAt,
        endedAt,
        endReason,
        endedById:
          endReason === TemporaryGrantEnd.ENDED_EARLY ? suiteAdmin.id : null,
      });
      if (live) {
        grantRoles.push({
          id: seedUuid(`temporary-grant-role:${i}`),
          userId: suiteAdmin.id,
          system: g.system,
          role: g.role,
          temporaryGrantId: id,
          createdAt: startedAt,
          updatedAt: startedAt,
        });
      }
      log.add(startedAt, {
        userId: suiteAdmin.id,
        actorId: suiteAdmin.id,
        type: AccountEventType.TEMP_ACCESS_STARTED,
        system: g.system,
        reason: g.reason,
        newValue: JSON.stringify({
          role: g.role,
          expiresAt: expiresAt.toISOString(),
        }),
        ...m,
      });
      if (endedAt && endReason) {
        log.add(endedAt, {
          userId: suiteAdmin.id,
          actorId:
            endReason === TemporaryGrantEnd.ENDED_EARLY ? suiteAdmin.id : null,
          type: AccountEventType.TEMP_ACCESS_ENDED,
          system: g.system,
          newValue: endReason,
          ...(endReason === TemporaryGrantEnd.ENDED_EARLY ? m : {}),
        });
      }
    });
    // Her live session opened the systems her live grants give
    const liveSession = sessions.find((s) => s.userId === suiteAdmin.id);
    if (liveSession) {
      liveSession.audiences = grantRoles.map((r) => r.system);
      const tokenClients = grantRoles
        .map((r) => CLIENT_OF[r.system])
        .filter((c) => input.clients.has(c));
      tokenClients.forEach((clientId, k) =>
        refreshTokens.push({
          id: seedUuid(`refresh-token:live:suite:${k}`),
          sessionId: liveSession.id as string,
          clientId,
          tokenHash: '',
          createdAt: liveSession.lastActivityAt,
        }),
      );
    }
  }

  return {
    events: log.rows,
    sessions,
    refreshTokens,
    deletionRequests,
    grants,
    grantRoles,
    skipped,
  };
}

/** Every seed id the history may have used, for the reset (AC-22). */
export function historySeedIds(personIds: readonly string[]): {
  events: string[];
  sessions: string[];
  refreshTokens: string[];
  deletionRequests: string[];
  grants: string[];
  grantRoles: string[];
} {
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  return {
    events: personIds.flatMap((id) =>
      range(EVENT_CAP).map((n) => seedUuid(`account-event:${id}:${n}`)),
    ),
    sessions: range(LIVE_SESSION_CAP).map((i) => seedUuid(`session:live:${i}`)),
    refreshTokens: [
      ...range(LIVE_SESSION_CAP).flatMap((i) =>
        range(4).map((k) => seedUuid(`refresh-token:live:${i}:${k}`)),
      ),
      ...range(4).map((k) => seedUuid(`refresh-token:live:suite:${k}`)),
    ],
    deletionRequests: range(DELETION_CAP).map((i) =>
      seedUuid(`deletion-request:${i}`),
    ),
    grants: range(GRANT_CAP).map((i) => seedUuid(`temporary-grant:${i}`)),
    grantRoles: range(GRANT_CAP).map((i) =>
      seedUuid(`temporary-grant-role:${i}`),
    ),
  };
}
