import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg, { Client } from 'pg';
import { EmailCheckService } from '../src/auth/admin/email-check.service';
import type { PrismaService } from '../src/shared/prisma.service';
import { dropTestDatabase } from './drop-test-database';

// Add a user (suite spec 0019, AC-22) on a real database: `_` and `%` in an email are plain
// characters, not SQL wildcards, and the letter case of the typed address does not matter. It
// makes a throwaway database on the server DATABASE_URL points at and applies every migration.
// Run it with `npm run test:db`.

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const folders = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const serverUrl = process.env.DATABASE_URL;
const dbName = `welinc_auth_emailcheck_${randomBytes(4).toString('hex')}`;

function urlFor(database: string): string {
  const url = new URL(serverUrl!);
  url.pathname = `/${database}`;
  url.search = '';
  return url.toString();
}

const caller = { suiteAdmin: true, adminOf: [] };

(serverUrl ? describe : describe.skip)(
  'suite spec 0019 AC-22 email check on a database',
  () => {
    let admin: Client;
    let pool: pg.Pool;
    let prisma: PrismaClient;
    let service: EmailCheckService;

    beforeAll(async () => {
      admin = new Client({ connectionString: urlFor('postgres') });
      await admin.connect();
      await admin.query(`CREATE DATABASE "${dbName}"`);
      pool = new pg.Pool({ connectionString: urlFor(dbName) });
      for (const folder of folders) {
        await pool.query(
          readFileSync(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'),
        );
      }
      prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
      service = new EmailCheckService(prisma as unknown as PrismaService);
      await prisma.user.create({
        data: {
          name: 'Juan Cruz',
          email: 'juan.cruz@welinc.com',
          passwordHash: 'x',
        },
      });
    });

    afterAll(async () => {
      await prisma?.$disconnect();
      await pool?.end();
      if (admin) await dropTestDatabase(admin, dbName);
      await admin?.end();
    });

    const status = async (email: string) =>
      (await service.check(email, 'VRMS', caller)).status;

    it('does not take "_" for any character', async () => {
      expect(await status('juan_cruz@welinc.com')).toBe('free');
    });

    it('does not take "%" for a wildcard', async () => {
      expect(await status('%@welinc.com')).toBe('free');
      expect(await status('juan%@welinc.com')).toBe('free');
    });

    it('still finds the account whatever the letter case or spaces typed', async () => {
      expect(await status('juan.cruz@welinc.com')).not.toBe('free');
      expect(await status('  Juan.Cruz@WeLinc.com ')).not.toBe('free');
    });
  },
);
