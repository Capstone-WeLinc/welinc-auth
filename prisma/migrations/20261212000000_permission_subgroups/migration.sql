-- Permission subgroups: an optional section inside a permission group, each with its own switch
-- on the portal's Roles page. Nullable and written only by catalog:sync (db:deploy runs it right
-- after this migration), so existing rows stay null until then and old readers are unaffected.

ALTER TABLE "system_permissions"
  ADD COLUMN "subgroup" VARCHAR(40);
