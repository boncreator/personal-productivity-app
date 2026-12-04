# Supabase and AI setup

## What the app does

- Routine activity remains available offline in the browser's IndexedDB.
- Email/password accounts are optional. When a user signs in, they choose whether to copy local data to the account or load the account copy onto that device.
- The cloud copy stores the same four local stores as a private JSON snapshot. It uses revision checks, an idempotent request ID, readback hashing, and a server-side import ledger. A second device conflict requires an explicit choice; changes are never silently merged.
- AI requests run only after a user submits them. The daily planner sends the date and the schedule description the user enters to Google Gemini; optional coaching sends the question and recent activity counts. Routine data, check-ins, journal entries and private notes are not included. A plan is reviewed before applying and only changes the selected date.
- Push reminders are optional and require sign-in. When enabled on a device, the app sends its active required activity titles, days, times, date exceptions, and time zone to Supabase so its scheduled Edge Function can deliver reminders while the app is closed. Push subscriptions and schedules are device-specific and are removed when reminders are disabled.
- The AI key and Supabase service key stay in Supabase Edge Function secrets. Neither belongs in a `VITE_*` variable.

The three original normalized data migrations remain in place. The snapshot migration preserves the app's current Dexie format while the normalized importer and conflict-merging flow remain future work. Do not point the app at normalized tables directly; client writes to those tables are deliberately disabled.

## What is configured in the repository

- Supabase JS client and account UI: email/password sign-up, sign-in, password reset, sign-out, and account deletion.
- Migrations for normalized tables, RLS hardening, notification storage, user snapshots, import verification, server-controlled AI usage limits, and scheduled push delivery.
- `ai-assistant`, `delete-account`, `manage-push-reminders`, and `send-push-reminders` Edge Functions. Reminder management requires a valid signed-in user token; scheduled delivery requires a server-only shared secret.
- Auth redirect URLs for local Vite development.
- `.env.example` uses `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_VAPID_PUBLIC_KEY`.

The local `.env` file uses the public Supabase variable names and `GEMINI_API_KEY`. Keep the Gemini key server-side; the local key belongs in the local Edge Function environment and must never be added to the frontend build environment. No hosted migration or Edge Function deployment is performed by the application source itself.

## What you need to do

1. **Choose the Supabase project.** Use a development project first. In Supabase, add your local development URL and the final site URL under **Authentication → URL Configuration**. Set the final site URL as the Site URL. Add preview URLs only if you intend to use them.
2. **Apply the migrations to development.** Start or link the intended development project, then apply migrations in timestamp order. Confirm the tables and RLS policies exist and test with two disposable users before using a production project. The push-reminder migration enables `pg_cron`, `pg_net`, and Supabase Vault, then schedules a delivery check every minute. It does nothing until the Vault secrets below are set.
   For local development, start the Supabase stack, apply migrations to the local database, and serve `ai-assistant` with `npx supabase functions serve ai-assistant --env-file .env`. Keep `GEMINI_API_KEY` in the server function environment; the Vite frontend must never receive it.
3. **Set email delivery.** Configure a real SMTP sender and a recovery email template in Supabase Auth. The local email catcher is for development only.
4. **Create VAPID keys.** Generate a VAPID public/private pair with `npx web-push generate-vapid-keys`. Keep the private key secret. The browser push protocol and VAPID keys do not charge you or your users.
5. **Set deploy variables.** In Netlify or Vercel, add `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and the VAPID public key as `VITE_VAPID_PUBLIC_KEY`. These are public client values. Never put the VAPID private key, Supabase secret/service-role key, or cron secret in the frontend.
6. **Add Edge Function secrets in Supabase.** Keep the existing `GEMINI_API_KEY` and `ALLOWED_ORIGINS` configuration. Also set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (for example `mailto:admin@example.com`), and a strong random `PUSH_CRON_SECRET`. Use the same `PUSH_CRON_SECRET` value for the Edge Function and the Vault entry below. Do not expose these server secrets in a `VITE_*` variable. `GEMINI_MODEL` remains optional and defaults to `gemini-3.5-flash-lite`.
7. **Configure the scheduled invocation.** In the Supabase SQL editor, add two Vault secrets using your actual project URL and the exact cron secret from step 6:

   ```sql
   select vault.create_secret('https://YOUR_PROJECT_REF.supabase.co', 'push_project_url');
   select vault.create_secret('YOUR_PUSH_CRON_SECRET', 'push_cron_secret');
   ```

   The migration's `pg_cron` job invokes `send-push-reminders` once per minute using those Vault values. Keep the project URL and cron secret private.
8. **Deploy the Edge Functions.** Deploy `ai-assistant`, `delete-account`, `manage-push-reminders`, and `send-push-reminders` to the same project after the migrations are applied.
9. **Deploy the frontend.** Build and publish `dist/`. Create a test account, confirm email, check password recovery, sync a test device, test conflict handling, test AI limits, test reminders on a supported browser, and test account deletion with disposable data.
10. **Only then use production.** Apply the reviewed migrations to the production project and add the same environment values and secrets there. Back up data first.

## Sync behavior and safety

- When local and cloud copies both contain data, the app asks which one to keep. Before loading the cloud copy, download a local backup. Before replacing the cloud copy, download a cloud backup.
- Sync is a whole snapshot per account. Concurrent updates are detected by revision and require choosing a copy; records are not silently combined across devices.
- After an upload, the client downloads the saved snapshot, checks its SHA-256 hash, and marks the import verified. Local IndexedDB and downloadable backups remain available.
- Deleting an account removes its cloud data. The app also clears the current device's local app data. Other devices can retain offline copies until their browser data is cleared.

## AI limits and costs

New accounts receive daily and monthly request/token limits for coaching and daily plans. The server reserves usage before contacting Gemini and records provider, model, token usage, and the generated reply for safe retries. The user’s original prompt is not stored by this app. These limits restrict usage but are not a hard dollar cap; Google bills the provider account separately. Set provider-side billing limits and alerts as well.

Do not run migrations against production until the disposable development project has passed the RLS, account deletion, migration, sync-conflict, and AI usage checks.

Push delivery itself and VAPID keys are free, and users do not pay for enabling reminders. Supabase Free includes quotas that may be sufficient for a small app, but its projects can pause after inactivity and scheduled invocations/database use count toward the project's limits. The app owner may need a paid Supabase plan if usage or availability requirements exceed those limits; check the current Supabase pricing and usage dashboard before deployment.

## Current deployment status

As of 2026-12-02, the production `huzu-grit` project had migrations through `202612020001` and the `ai-assistant` function deployed. The push-reminder migration and its functions are new and must be applied/deployed before push delivery works. `GEMINI_API_KEY` is configured as a server-side Edge Function secret. `ALLOWED_ORIGINS` currently permits `http://localhost:5173` and `http://127.0.0.1:5173` for local use. Add the exact Netlify site origin before using the hosted site; do not guess or use a wildcard. The `delete-account` function has not been deployed.
