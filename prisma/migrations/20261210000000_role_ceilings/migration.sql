-- Suite spec 0024 (role ceilings): system_permissions.admin_only and system_roles.ceiling,
-- backfilled for systems with permissions so PATCH enforces ceilings immediately after the
-- migration runs, before the first catalog:sync. Systems without permissions keep ceiling NULL.

ALTER TABLE "system_permissions"
  ADD COLUMN "admin_only" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "system_roles"
  ADD COLUMN "ceiling" VARCHAR(10);

ALTER TABLE "system_roles"
  ADD CONSTRAINT "system_roles_ceiling_check"
  CHECK ("ceiling" IS NULL OR "ceiling" IN ('locked', 'level', 'defaults'));

-- Mark the five VRMS Admin only permissions
UPDATE "system_permissions"
   SET "admin_only" = true
 WHERE "system" = 'VRMS'::"SystemType"
   AND "key" IN (
     'team.manage',
     'garages.all',
     'team.garages.manage',
     'settings.manage',
     'audit.view'
   );

-- Backfill VRMS built in and custom roles, plus any other system that already has permissions
UPDATE "system_roles" AS r
   SET "ceiling" = CASE
     WHEN NOT r."is_built_in" THEN 'level'
     WHEN r."system" = 'VRMS'::"SystemType" AND r."code" = 'MECHANIC' THEN 'defaults'
     WHEN r."is_system_admin" THEN 'locked'
     ELSE 'level'
   END
 WHERE r."system" = 'VRMS'::"SystemType"
    OR EXISTS (
      SELECT 1 FROM "system_permissions" AS p WHERE p."system" = r."system"
    );

-- An admin role on a system with permissions must always be locked
ALTER TABLE "system_roles"
  ADD CONSTRAINT "system_roles_admin_ceiling_check"
  CHECK (NOT "is_system_admin" OR "ceiling" IS NULL OR "ceiling" = 'locked');
