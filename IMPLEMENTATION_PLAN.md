# Product implementation and release plan

## Current product

- **Frontend:** React 19 + TypeScript + Vite. Netlify and Vercel static deployment configs exist. The PWA build succeeds.
- **Local data:** Dexie / IndexedDB keeps activities, completions, entries, and settings. Local records remain on-device and available offline.
- **New user setup:** New installs do not automatically receive a personal routine. Users can start empty or explicitly choose a neutral editable sample. Existing local databases are not cleared by the code update.
- **Accounts:** Supabase email/password sign-up, sign-in, reset, sign-out, account-scoped cloud copies, conflict choice, and account deletion UI are implemented in the app.
- **Cloud sync:** Local stores are copied as a single user-scoped JSON snapshot using server-side revision checks, request IDs, RLS, and readback hash verification. This is a deliberate migration path that preserves the existing Dexie format. It is not the per-record normalized importer described in the original proposal. A conflict presents Keep this device or Keep the account copy; there is no automatic merge or Realtime sync.
- **AI:** The `ai-assistant` Edge Function calls Google Gemini for daily planning and optional coaching. A dedicated Plan tab is the primary entry point. A daily plan is date-specific, reviewed by the user, and overlays recurring activities for that date only; earlier check-ins and the recurring template remain intact. Routine and check-in data are not sent. Server-side request and token limits are enforced, and generated replies are retained for safe retries.
- **Security:** Supabase migrations add RLS and trusted server functions. Client writes to the normalized application tables remain disabled. Account deletion removes cloud records and current-device IndexedDB; offline data on other devices must be cleared by the user.

## Implemented in the repository

1. Chronological planner ordering and tests were added in the current working changes.
2. Personal routine defaults and goals were replaced with a neutral sample and generic targets; sample installation is opt-in.
3. Supabase client setup and email/password account flows were added.
4. An additive snapshot schema/RPC was added for owner-only read, revision-checked writes, idempotency metadata, and verified local import.
5. The app now asks the user to choose a data copy when local and cloud data differ; it requires backups before replacing either copy.
6. A secured Gemini Edge Function was added for daily planning and coaching, with explicit consent, validated date-specific output, request deduplication, and server-side usage caps.
7. A secured account deletion function and confirmation flow were added.
8. Deploy and setup documentation was updated.

## Remaining before public production use

1. Apply all migrations to a disposable development Supabase project and review the actual schema, functions, RLS, and auth triggers.
2. Test with two disposable users: owner isolation, signup/profile creation, recovery, snapshot copy/readback, conflict choices, local backup restoration, usage limits, and account deletion.
3. Set production Auth URLs and a real SMTP sender. Add the production site origin to `ALLOWED_ORIGINS`.
4. Store `GEMINI_API_KEY` as a Supabase Edge Function secret; never put it in frontend environment variables. Configure Google billing controls.
5. Deploy the Edge Functions and frontend to a staging site, then run the complete release checks and a Safari/iOS install check.
6. Back up and apply migrations to production only after staging passes. Add the public Supabase URL/publishable key to the hosting build settings.

## Known limits

- Cloud sync stores a whole snapshot, not normalized rows. It does not merge changes made concurrently on different devices.
- The original normalized schema and sync journals remain candidates for a later per-record sync system; they are not the active application data path.
- AI usage limits cap requests and tokens, not dollars. Provider-side billing limits and alerts are still needed.
- As of 2026-12-02, migrations through 202612020001 and `ai-assistant` are deployed to production `huzu-grit`. `delete-account` remains undeployed. The current CORS allowlist supports local Vite origins; add the exact Netlify origin before using AI on the hosted site.
- Account retention/privacy disclosures and local copies on other devices should be included in product-facing privacy terms before broad public launch.
