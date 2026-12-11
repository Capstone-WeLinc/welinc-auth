-- Chief Mechanics encode costs by default: prisma/catalog/vrms.ts turns ticket.costs.edit on for
-- CHIEF_MECHANIC. catalog:sync only writes defaults into new cells, so this turns the existing
-- Chief cell on where it is off, logs the change like a sync does, and raises the matrix version
-- so VRMS reloads it. A database with no cell yet gets it from the next catalog:sync instead.
-- Data only; running it twice changes nothing more.

WITH changed AS (
  UPDATE "role_permissions"
     SET "allowed" = true,
         "updated_at" = CURRENT_TIMESTAMP,
         "updated_by_id" = NULL
   WHERE "system" = 'VRMS'::"SystemType"
     AND "role" = 'CHIEF_MECHANIC'
     AND "key" = 'ticket.costs.edit'
     AND "allowed" = false
  RETURNING "system", "role", "key"
), logged AS (
  INSERT INTO "permission_changes"
    ("id", "system", "role", "key", "before", "after", "actor_name", "note")
  SELECT gen_random_uuid(), "system", "role", "key", false, true, 'Catalog sync',
         'Chief Mechanics encode costs by default'
    FROM changed
  RETURNING "system"
)
UPDATE "permission_matrices"
   SET "version" = "version" + 1,
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "system" = 'VRMS'::"SystemType"
   AND EXISTS (SELECT 1 FROM logged);
