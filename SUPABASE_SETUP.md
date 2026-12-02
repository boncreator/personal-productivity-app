# Supabase and AI setup

## What the app does

- Routine activity remains available offline in the browser's IndexedDB.
- Email/password accounts are optional. When a user signs in, they choose whether to copy local data to the account or load the account copy onto that device.
- The cloud copy stores the same four local stores as a private JSON snapshot. It uses revision checks, an idempotent request ID, readback hashing, and a server-side import ledger. A second device conflict requires an explicit choice; changes are never silently merged.
- AI requests run only after a user submits them and checks a consent box. The daily planner sends the date and the schedule description the user enters to Google Gemini; optional coaching sends the question and recent activity counts. Routine data, check-ins, journal entries and private notes are not included. A plan is reviewed before applying and only changes the selected date.
- The AI key and Supabase service key stay in Supabase Edge Function secrets. Neither belongs in a `VITE_*` variable.

The three original normalized data migrations remain in place. The snapshot migration preserves the app's current Dexie format while the normalized importer and conflict-merging flow remain future work. Do not point the app at normalized tables directly; client writes to those tables are deliberately disabled.

## What is configured in the repository

- Supabase JS client and account UI: email/password sign-up, sign-in, password reset, sign-out, and account deletion.
- Migrations for normalized tables, RLS hardening, notification storage, user snapshots, import verification, and server-controlled AI usage limits.
- `ai-assistant` and `delete-account` Edge Functions; both require a valid signed-in user token.
- Auth redirect URLs for local Vite development.
- `.env.example` uses `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`.

The local `.env` file uses the public Supabase variable names and `GEMINI_API_KEY`. Keep the Gemini key server-side; the local key belongs in the local Edge Function environment and must never be added to the frontend build environment. No hosted migration or Edge Function deployment is performed by the application source itself.

## What you need to do

1. **Choose the Supabase project.** Use a development project first. In Supabase, add your local development URL and the final site URL under **Authentication → URL Configuration**. Set the final site URL as the Site URL. Add preview URLs only if you intend to use them.
2. **Apply the migrations to development.** Start or link the intended development project, then apply migrations in timestamp order. Confirm the tables and RLS policies exist and test with two disposable users before using a production project.
   For local development, start the Supabase stack, apply migrations to the local database, and serve `ai-assistant` with `npx supabase functions serve ai-assistant --env-file .env`. Keep `GEMINI_API_KEY` in the server function environment; the Vite frontend must never receive it.
3. **Set email delivery.** Configure a real SMTP sender and a recovery email template in Supabase Auth. The local email catcher is for development only.
4. **Set deploy variables.** In Netlify or Vercel, add `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` to the build environment. These are public client values. Never add the Supabase secret/service-role key there.
5. **Add the Edge Function secrets in Supabase.** Set `GEMINI_API_KEY` and `ALLOWED_ORIGINS` to the exact site origins, comma-separated. `GEMINI_MODEL` is optional and defaults to `gemini-3.5-flash-lite`, a high-throughput model with structured output and thinking support. Never expose the Gemini key in a `VITE_*` variable.
6. **Deploy the two Edge Functions.** Deploy `ai-assistant` and `delete-account` to the same project after the migrations are applied.
7. **Deploy the frontend.** Build and publish `dist/`. Create a test account, confirm email, check password recovery, sync a test device, test conflict handling, test AI consent/limits, and test account deletion with disposable data.
8. **Only then use production.** Apply the reviewed migrations to the production project and add the same environment values and secrets there. Back up data first.

## Sync behavior and safety

- When local and cloud copies both contain data, the app asks which one to keep. Before loading the cloud copy, download a local backup. Before replacing the cloud copy, download a cloud backup.
- Sync is a whole snapshot per account. Concurrent updates are detected by revision and require choosing a copy; records are not silently combined across devices.
- After an upload, the client downloads the saved snapshot, checks its SHA-256 hash, and marks the import verified. Local IndexedDB and downloadable backups remain available.
- Deleting an account removes its cloud data. The app also clears the current device's local app data. Other devices can retain offline copies until their browser data is cleared.

## AI limits and costs

New accounts receive daily and monthly request/token limits for coaching and daily plans. The server reserves usage before contacting Gemini and records provider, model, token usage, and the generated reply for safe retries. The user’s original prompt is not stored by this app. These limits restrict usage but are not a hard dollar cap; Google bills the provider account separately. Set provider-side billing limits and alerts as well.

Do not run migrations against production until the disposable development project has passed the RLS, account deletion, migration, sync-conflict, and AI usage checks.

## Current deployment status

As of 2026-12-02, all six repository migrations through `202612020001` and the `ai-assistant` function are deployed to the production `huzu-grit` project. `GEMINI_API_KEY` is configured as a server-side Edge Function secret. `ALLOWED_ORIGINS` currently permits `http://localhost:5173` and `http://127.0.0.1:5173` for local use. Add the exact Netlify site origin before using the hosted site; do not guess or use a wildcard. The `delete-account` function has not been deployed.
