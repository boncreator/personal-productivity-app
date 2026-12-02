# Database hardening migration review

## Status and scope

The original additive migrations are 202611300001–202611300003. The active app integration adds 202612010001_user_snapshot_sync.sql and 202612010002_ai_request_limits.sql, plus `ai-assistant` and `delete-account` Edge Functions. The app connects to Supabase for Auth and optional snapshot sync. As of 2026-12-02, migrations through 202612020001 and the `ai-assistant` Edge Function are deployed to the production `huzu-grit` project. The `delete-account` Edge Function is not deployed.

The original normalized application tables remain read-only to authenticated clients. This prevents direct table writes from bypassing revision checks and mutation idempotency. The app currently syncs the existing Dexie format through a separate revision-checked snapshot RPC.

## Schema changes

### Sync records

- Adds revision, last_mutation_id, and sync_updated_at to synchronized records. Existing records receive revision 1. A database trigger increments revisions on updates and records server time.
- Keeps routine templates in routine_activities. activity_completions continues to identify an occurrence by (user_id, activity_id, occurrence_date); a Monday completion is not a Tuesday completion.
- Adds sync_mutations, keyed by (user_id, mutation_id), to store each operation’s request identity, record identity, base/result revision, payload hash, outcome, and response. A future server transaction must insert/check this key before changing a row and return the stored result for retries.
- Adds sync_conflicts with client base revision and client/server snapshots.
- Adds sync_tombstones, keyed by owner, table type, and stable record UUID. Delete triggers create tombstones; recreating the same UUID clears one. Account deletion cascades and skips transient tombstone creation.
- Adds sync_devices for per-user device identity, last-seen/last-sync timestamps, and opaque per-device pull cursors. A future sync endpoint must define cursor ordering and retain tombstones until offline devices can safely observe them.
- The schema provides the metadata and unique constraints; the atomic RPC/Edge Function, retry loop, and conflict UI are not implemented.
- The future write endpoint must treat reuse of a mutation ID with the same payload hash as a retry, reject reuse with a different hash, compare base_revision under a row lock, and record conflicts atomically. Realtime publication/subscriptions are not configured by this migration.

### Active local snapshot sync

- Migration 202612010001 adds `user_snapshots` and `user_snapshot_imports`, both owner-readable and not directly writable by clients.
- `get_my_snapshot`, `save_my_snapshot`, and `verify_my_snapshot_import` derive the owner from `auth.uid()`. The save RPC uses a per-user lock, a base revision, a stable request ID, a payload hash, a 2 MB limit, and an explicit readback-verification step.
- The client preserves local IndexedDB, downloads a backup before replacing a device copy, and offers an explicit choice when both copies differ. It does not auto-merge concurrent device changes.
- This active snapshot path preserves the Dexie export format. It does not populate the normalized tables above or use the older per-record `local_migrations` mapping ledger.

#### Conflict strategy

Use optimistic concurrency, not last-write-wins. Every client mutation carries the last revision it observed as base_revision plus a fresh mutation UUID and canonical payload hash. The future transaction first checks (user_id, mutation_id): an existing matching hash returns its stored result; a reused ID with a different hash is rejected. For an update/delete it locks the owned row and compares base_revision with revision. A match applies one mutation, advances revision, and commits its result. A mismatch leaves the row unchanged and writes a sync_conflicts snapshot containing both versions. The client presents Keep cloud, Keep mine, or a user-edited merge. Any resolution is a new mutation based on the latest server revision; timestamps order feeds only and never decide the winner.

### Goal tracking

- goal_milestones stores dated target steps under a goal.
- goal_progress stores dated numeric progress history, units, and notes.
- goal_activities links a user’s weekly activity template to a goal.
- Composite owner foreign keys prevent linking a goal to another user’s activity or goal.

### Notifications

Migration 003 adds user-owned in-app notifications with type, title, message, read timestamp, creation/update timestamps, optional related-record type/UUID, metadata, and a revision. Owner-only reads and indexes support newest and unread lists. The related record is polymorphic, so trusted server code must validate that it belongs to the notification owner. Client writes remain disabled until the authenticated write endpoint exists. No push delivery is included.

### Local migration mapping

- Adds verification_state and verification metadata to local_migrations, preserving the legacy status column and existing rows.
- Adds local_migration_records, mapping Dexie store + local string ID to a cloud record type + UUID for a specific user and migration. It stores source/verified hashes, import status, and verification status.
- Unique constraints prevent the same local source row from being mapped twice in one migration or two source rows from claiming the same user-owned cloud row.
- Only the server role may write the ledger/mappings. Triggers permit mapping edits only while the parent is in_progress, freeze mappings on entry to verified, verify expected counts and per-row hash matches before verified, and require verified before completed. The legacy status values on pre-existing migration rows are preserved but are not treated as proof; the new verification_state starts at not_started.
- The importer, canonical hash algorithm, cloud record conversion rules, and a user-facing conflict resolution flow remain to be implemented. The migration ledger alone is not the importer.

### AI usage

- Extends ai_usage with request UUID, provider/model, token counts, estimated/actual micro-USD costs, usage window, reserved-token estimate, and request state. Existing rows receive unique request UUIDs and completed status.
- Adds server-managed ai_usage_limits with per-user/task/window request, token, and cost limits.
- Authenticated users can read only their own usage and limits. Client roles have no write privileges. Only trusted server code may reserve or finalize usage. The Edge Function must derive the user from a verified access token, reserve idempotently before provider calls, enforce limits transactionally, then store actual usage. No AI provider or secret is configured by this migration.

### Indexes

The migrations add query paths for owner/status/date on goals, habits, projects, journals, recommendations, conversations, drafts, goal progress/milestones, notifications, plus mutation/conflict/tombstone/device and migration lookup paths. Existing routine activity (user_id, routine_id, day_of_week, start_time), completion (user_id, activity_id, occurrence_date), weekly review, and migration source uniqueness indexes are reused. Duplicate indexes covered by unique constraints were omitted.

## RLS and permissions

The first migration’s owner_all RLS policies cover the original user tables. This migration replaces them with owner-only SELECT policies and revokes client write privileges on application records until the transactional sync RPC is implemented. This is a deliberate safety gate, not a finished app permission model.

local_migrations, local_migration_records, ai_usage, ai_usage_limits, notifications, and sync journals are also read-only to authenticated clients. Server role writes are expected to use a trusted Edge Function/RPC. Never put the service-role key in Vite variables or send it to a client.

All new goal tables have owner RLS. Goal/activity and migration/mapping foreign keys include user_id. User deletion cascades through all user-owned data, including progress, usage, mappings, conflicts, and sync state.

## Development application and verification

Do not target production. First use a disposable local Supabase stack or a separate development project with no production data. The SQL was not executed in this task.

1. Review all five migration files in order. Back up the disposable development database if it contains data worth retaining.
2. For local Supabase CLI, run supabase start and then supabase db reset only against the local stack. For a remote development project, first link the explicit development project reference and verify it with the CLI, then apply with supabase db push. Do not run these commands against production.
3. Confirm the new tables, columns, indexes, triggers, grants, and RLS policies exist. Confirm existing user data row counts are unchanged.
4. Create two disposable Auth users, A and B. Through PostgREST using A’s access token, query a row pre-created for B: it must not be returned. Repeat in the other direction. Do not use the SQL editor’s service role for this RLS test.
5. With either access token, attempt to insert/update/delete a row in each normalized application table, notifications, ai_usage, ai_usage_limits, local_migrations, local_migration_records, and sync journals. These writes must be denied. Confirm snapshot writes work only through the three authenticated RPCs and cannot read or change another user’s snapshot.
6. Through a controlled local owner/service-role test fixture, attempt to create a goal_activities row using user A’s user_id with user B’s goal_id or activity_id; the composite foreign key must reject it. Do the same for activity completion and migration mapping ownership.
7. Test revisions: insert a fixture at revision 1, update it and confirm revision increments to 2, delete it and confirm a tombstone appears. Reinsert the same UUID and confirm its tombstone clears. Verify completion uniqueness permits the same template on two different dates and rejects duplicate writes for the same date.
8. Test migration verification: incomplete counts, mismatched hashes, and direct authenticated ledger writes must fail. A fully imported and verified mapping set may transition in_progress → verified → completed; later mapping edits must fail.
9. Test AI usage: authenticated insert/update/delete and limit changes must fail; the server function reserves one request per idempotency key, enforces request/token windows, stores token totals, and returns cached completed output on a retry.
10. Use the `delete-account` function with a disposable user and confirm the user's cloud rows are cascaded without exposing data to the other test user. Check that the current device clears local data and document that other offline devices retain their local copy until cleared.

## Rollback plan

This migration is additive, but indexes, policies, triggers, and new columns may be used once clients or server code depend on it. There is no automatic destructive rollback script.

- Before applying in development, take a backup if that project contains data to retain.
- If migration validation fails before use, stop and preserve the database for diagnosis; do not apply an improvised DROP script.
- If later testing requires rollback, first disable the development endpoints using these tables, export and verify all new data, then prepare a separately reviewed rollback for that development project only. Drop new tables only after their data is accounted for; remove added columns only after confirming no code or data relies on them.
- Preserve the existing migration and local Dexie database. Never use rollback steps against production without a separate reviewed backup/restore plan.

## Remaining before production

The SQL and functions are candidates for a disposable development project after static review, not production. Required work remains: apply and validate all five migrations; deploy and test both functions; add repeatable automated RLS, sync, and AI quota checks; review snapshot size and lock behavior with realistic data; configure SMTP, redirect URLs, provider secrets, and billing limits; and complete product privacy/retention review. The normalized per-record importer, conflict merge UI, Realtime subscriptions, device cursors, and tombstone acknowledgements are explicitly deferred; current sync uses whole snapshots with user-selected conflict resolution.
