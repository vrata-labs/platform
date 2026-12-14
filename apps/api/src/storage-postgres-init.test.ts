import assert from "node:assert/strict";
import test from "node:test";
import { ensureIntegrationStorageSchema } from "./storage-postgres-integration-schema.js";
import { createStorageInitHarness } from "./testing/storage-postgres-init-harness.js";

test("Postgres integration schema is additive and keeps managed rows from being deleted", async () => {
  const h = createStorageInitHarness();
  await ensureIntegrationStorageSchema(h.client);
  const sql = h.queries.map(query => query.sql.replace(/\s+/g, " ").trim());
  const guestAccessColumn = "alter table integration_rooms add column if not exists guest_access text not null default 'owner' check (guest_access in ('owner', 'invite', 'public'))";
  // New integration tables, indexes and columns; the triggers enforce close and policy revision semantics.
  assert(sql.every(statement => /^create (table|(?:unique )?index) if not exists integration_/.test(statement)
     || /^alter table integration_[a-z_]+ (add column if not exists [^,]+(, )?)+$/.test(statement)
     || statement === guestAccessColumn
    || /^create or replace (function|trigger) integration_rooms_closed_terminal\b/.test(statement)
    || /^create or replace function vrata_version_managed_browser_policy\(\).*; create or replace trigger version_managed_browser_policy before update of status, media_modes, access_until, grace_seconds on integration_rooms for each row execute function vrata_version_managed_browser_policy\(\);$/.test(statement)), sql.join("\n"));
  assert(!sql.some(statement => /on delete cascade|drop |alter table (rooms|tenants)|alter column/.test(statement)));
  assert(sql.some(statement => statement.includes("room_id text primary key references rooms(room_id),")));
  assert(sql.some(statement => statement.includes("constraint integration_operations_principal_key_unique unique (principal, idempotency_key)")));
  assert(sql.includes("create unique index if not exists integration_room_admin_active_idx on integration_room_administrators (room_id, subject) where revoked_at is null"));
  assert(sql.includes(guestAccessColumn));
});
