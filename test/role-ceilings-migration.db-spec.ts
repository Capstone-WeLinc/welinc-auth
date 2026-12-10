import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { dropTestDatabase } from './drop-test-database';

// Suite spec 0024: the role_ceilings migration against a real database. Creates a throwaway
// database, applies every migration before role_ceilings, inserts VRMS permission rows and
// live/archived custom roles, applies role_ceilings, and checks the backfill and CHECK rules.

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const CEILINGS_MIGRATION = '20261210000000_role_ceilings';

const folders = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
const before = folders.filter((f) => f < CEILINGS_MIGRATION);
const fromCeilings = folders.filter((f) => f >= CEILINGS_MIGRATION);
const sqlOf = (folder: string) =>
  readFileSync(join(MIGRATIONS, folder, 'migration.sql'), 'utf8');

const serverUrl = process.env.DATABASE_URL;
const dbName = `welinc_auth_migtest_${randomBytes(4).toString('hex')}`;

function urlFor(database: string): string {
  const url = new URL(serverUrl!);
  url.pathname = `/${database}`;
  url.search = '';
  return url.toString();
}

const ADMIN_ONLY_KEYS = [
  'audit.view',
  'garages.all',
  'settings.manage',
  'team.garages.manage',
  'team.manage',
];

(serverUrl ? describe : describe.skip)(
  'spec 0024 role_ceilings migration on a fixture database',
  () => {
    let admin: Client;
    let db: Client;

    beforeAll(async () => {
      admin = new Client({ connectionString: urlFor('postgres') });
      await admin.connect();
      await admin.query(`CREATE DATABASE "${dbName}"`);
      db = new Client({ connectionString: urlFor(dbName) });
      await db.connect();

      for (const folder of before) await db.query(sqlOf(folder));

      // Seed VRMS permissions (the five adminOnly keys plus a regular key)
      for (const [i, key] of [...ADMIN_ONLY_KEYS, 'ticket.view'].entries()) {
        await db.query(
          `INSERT INTO "system_permissions"
             ("system", "key", "label", "group", "description", "sort_order", "locked_roles", "default_roles")
           VALUES ('VRMS', $1, $1, 'Group', 'desc', $2, ARRAY[]::VARCHAR(40)[], ARRAY['ADMIN']::VARCHAR(40)[])`,
          [key, i],
        );
      }

      // Seed a live custom role and an archived custom role in VRMS
      await db.query(
        `INSERT INTO "system_roles"
           ("system", "code", "name", "description", "sort_order", "is_system_admin", "is_built_in", "copied_from", "updated_at")
         VALUES
           ('VRMS', 'C_LEAD', 'Lead', 'Live custom role', 1000, false, false, 'CHIEF_MECHANIC', CURRENT_TIMESTAMP),
           ('VRMS', 'C_OLD', 'Old', 'Archived custom role', 1000, false, false, 'MECHANIC', CURRENT_TIMESTAMP)`,
      );
      await db.query(
        `UPDATE "system_roles" SET "deleted_at" = CURRENT_TIMESTAMP
          WHERE "system" = 'VRMS' AND "code" = 'C_OLD'`,
      );

      for (const folder of fromCeilings) await db.query(sqlOf(folder));
    });

    afterAll(async () => {
      await db?.end();
      if (admin) {
        await dropTestDatabase(admin, dbName);
        await admin.end();
      }
    });

    it('marks the exact five VRMS permissions admin_only and leaves others false (AC-1)', async () => {
      const { rows } = await db.query<{ key: string; admin_only: boolean }>(
        `SELECT "key", "admin_only" FROM "system_permissions"
          WHERE "system" = 'VRMS' ORDER BY "key"`,
      );
      expect(rows).toEqual([
        { key: 'audit.view', admin_only: true },
        { key: 'garages.all', admin_only: true },
        { key: 'settings.manage', admin_only: true },
        { key: 'team.garages.manage', admin_only: true },
        { key: 'team.manage', admin_only: true },
        { key: 'ticket.view', admin_only: false },
      ]);
    });

    it('backfills VRMS built in and custom role ceilings, leaving VMMS and BMS null (AC-2, AC-3, AC-11)', async () => {
      const { rows } = await db.query<{
        system: string;
        code: string;
        ceiling: string | null;
      }>(
        `SELECT "system"::text AS "system", "code", "ceiling"
           FROM "system_roles"
          ORDER BY "system", "code"`,
      );
      const byKey = new Map(
        rows.map((r) => [`${r.system}:${r.code}`, r.ceiling]),
      );
      expect(byKey.get('VRMS:ADMIN')).toBe('locked');
      expect(byKey.get('VRMS:CHIEF_MECHANIC')).toBe('level');
      expect(byKey.get('VRMS:MECHANIC')).toBe('defaults');
      expect(byKey.get('VRMS:C_LEAD')).toBe('level');
      expect(byKey.get('VRMS:C_OLD')).toBe('level');

      const otherSystems = rows.filter((r) => r.system !== 'VRMS');
      expect(otherSystems.length).toBeGreaterThan(0);
      expect(otherSystems.every((r) => r.ceiling === null)).toBe(true);
    });

    it('refuses unknown ceiling values through system_roles_ceiling_check', async () => {
      await expect(
        db.query(
          `UPDATE "system_roles" SET "ceiling" = 'bogus'
            WHERE "system" = 'VRMS' AND "code" = 'MECHANIC'`,
        ),
      ).rejects.toThrow(/system_roles_ceiling_check/);
    });

    it('refuses a non-locked ceiling on an is_system_admin role while allowing locked and null', async () => {
      await expect(
        db.query(
          `UPDATE "system_roles" SET "ceiling" = 'level'
            WHERE "system" = 'VRMS' AND "code" = 'ADMIN'`,
        ),
      ).rejects.toThrow(/system_roles_admin_ceiling_check/);

      await expect(
        db.query(
          `UPDATE "system_roles" SET "ceiling" = 'defaults'
            WHERE "system" = 'VRMS' AND "code" = 'ADMIN'`,
        ),
      ).rejects.toThrow(/system_roles_admin_ceiling_check/);

      await expect(
        db.query(
          `UPDATE "system_roles" SET "ceiling" = 'locked'
            WHERE "system" = 'VRMS' AND "code" = 'ADMIN'`,
        ),
      ).resolves.toBeDefined();

      await expect(
        db.query(
          `UPDATE "system_roles" SET "ceiling" = NULL
            WHERE "system" = 'VMMS' AND "code" = 'ADMIN'`,
        ),
      ).resolves.toBeDefined();
    });
  },
);
