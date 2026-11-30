import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import type { ConfigService } from '@nestjs/config';

import type { Env } from '../src/config/env';
import { GeoService } from '../src/auth/events/geo.service';

import {
  checkManifest,
  loadManifest,
  seedGuard,
  type CatalogView,
  type Manifest,
} from './seeds/manifest';
import {
  hashSeedPasswords,
  readUsersBefore,
  resetUsers,
  SeedConflictError,
  seedPeople,
} from './seeds/users.seed';
import { seedClients } from './seeds/clients.seed';
import { retireSeedPeople } from './seeds/retired.seed';
import { printSeedSummary } from './seeds/summary';
import {
  finishSeedCustomRoles,
  SeedCustomRoleError,
  upsertSeedCustomRoles,
  withSeedCustomRoles,
} from './seeds/custom-roles.seed';
import { seedAuthHistory } from './seeds/history.seed';
import { seedNumber } from './seeds/seed-ids';

// `npm run seed` (spec 0006): upserts the people in seeds/people.json, then the client
// registry, then a year of history (VRMS spec 0032, AC-19 to AC-23). `npm run seed -- --reset`
// first removes every user, on a local database only.

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  // AC-9, AC-10: decided before any connection is opened
  const mode = seedGuard({
    nodeEnv: process.env['NODE_ENV'],
    seedAllow: process.env['SEED_ALLOW'],
    databaseUrl: process.env['DATABASE_URL'],
    reset: process.argv.slice(2).includes('--reset'),
  });
  if (!mode.ok) fail(mode.message);

  let manifest: Manifest;
  try {
    manifest = loadManifest();
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    // AC-2: the manifest against itself and the catalog, every problem at once
    const catalog: CatalogView = {
      systems: await prisma.system.findMany({
        select: { code: true, maxRolesPerUser: true },
      }),
      roles: await prisma.systemRole.findMany({
        select: { system: true, code: true, isSystemAdmin: true },
      }),
    };
    if (catalog.roles.length === 0) {
      fail('The role catalog is empty. Run npm run db:deploy first.');
    }
    // VRMS spec 0032, AC-23: people.json may hold the seed's custom roles, made in the transaction
    const problems = checkManifest(manifest, withSeedCustomRoles(catalog));
    if (problems.length > 0) {
      fail(
        `people.json has ${problems.length} problem(s), nothing was written:\n  ${problems.join('\n  ')}`,
      );
    }

    // AC-10: staging gets no broken state accounts
    const people = mode.staging
      ? manifest.people.filter((p) => p.group !== 'state')
      : manifest.people;

    console.log(
      mode.reset
        ? 'Resetting every user, then seeding people...'
        : 'Seeding people...',
    );
    const hashes = await hashSeedPasswords(manifest);
    const now = new Date();
    let retired = 0;
    // Spec 0005, AC-3: one transaction, so the directory feed sees one change per person
    await prisma.$transaction(
      async (tx) => {
        const before = await readUsersBefore(tx, people);
        if (mode.reset) await resetUsers(tx);
        await upsertSeedCustomRoles(tx);
        await seedPeople(tx, people, hashes, now, before, !mode.reset);
        await finishSeedCustomRoles(
          tx,
          people.find((p) => p.suiteAdmin === true)?.id ?? null,
        );
        // VRMS spec 0032, AC-19a: people who left the roster leave like a portal delete
        retired = await retireSeedPeople(tx, now);
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
    console.log(
      `  ${people.length} seed people applied${retired ? `, ${retired} who left the roster deleted` : ''}.\n`,
    );

    // AC-11: clients are updated in place, never cleaned (spec 0002, AC-13)
    await seedClients(prisma);

    // VRMS spec 0032, AC-19 to AC-22: the history, replacing only the seed's own rows
    console.log('Seeding a year of sign ins, requests, grants and sessions...');
    const geo = await geoLookup();
    const history = await prisma.$transaction(
      (tx) =>
        seedAuthHistory(tx, {
          now,
          seed: seedNumber(process.env['SEED']),
          people,
          allPeople: manifest.people,
          lengths: sessionLengths(),
          geo,
        }),
      { timeout: 300_000, maxWait: 10_000 },
    );
    console.log(
      `  ${history.events} account events, ${history.sessions} live sessions, ` +
        `${history.deletionRequests} deletion requests, ${history.grants} temporary grants, ` +
        `${history.roleEvents} role events and ${history.permissionChanges} permission changes ` +
        `(${history.cleared} old seed rows replaced).`,
    );
    for (const line of history.skipped) console.log(`  Skipped ${line}.`);
    console.log('');

    printSeedSummary(people, manifest, mode.staging);
  } catch (e) {
    if (e instanceof SeedConflictError) fail(e.message);
    if (e instanceof SeedCustomRoleError) fail(e.message);
    throw e;
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

/** The session service's lengths (spec 0003), from the same variables and defaults. */
function sessionLengths() {
  const whole = (name: string, fallback: number) => {
    const n = Number(process.env[name]);
    return process.env[name] && Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    webIdleMinutes: whole('WEB_SESSION_IDLE_MINUTES', 30),
    webMaxHours: whole('WEB_SESSION_MAX_HOURS', 12),
    mobileIdleDays: whole('MOBILE_SESSION_IDLE_DAYS', 7),
  };
}

/** The offline DB-IP files when present (spec 0011, AC-17); without them places stay empty. */
async function geoLookup() {
  const files: Record<string, string> = {
    GEOIP_COUNTRY_FILE:
      process.env['GEOIP_COUNTRY_FILE']?.trim() || 'geo/dbip-country-lite.mmdb',
    GEOIP_ASN_FILE:
      process.env['GEOIP_ASN_FILE']?.trim() || 'geo/dbip-asn-lite.mmdb',
  };
  const geo = new GeoService({
    get: (name: string) => files[name],
  } as unknown as ConfigService<Env, true>);
  await geo.onModuleInit();
  return (ip: string | null) => geo.lookup(ip);
}

main().catch((e) => {
  console.error('Auth seed failed:', e);
  process.exit(1);
});
