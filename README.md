# Foresite Rhythm

An offline-first routine companion with a daily Gemini planner. Describe what changed today, review a proposed schedule, and apply it to that date while keeping the weekly routine and earlier check-ins intact. Activity data stays in the current browser by default. Users can optionally sign in and keep a private cloud backup that can be used on another device.

## Run locally

```sh
npm install
npm run dev
```

For a production build and PWA preview:

```sh
npm run build
npm run preview
```

Copy `.env.example` to `.env` and add a Supabase URL and publishable key to enable accounts locally. Apply the migrations to a development Supabase project and deploy the Edge Functions before trying account sync, AI, or push reminders. Push reminders also require VAPID configuration. See [Supabase and AI setup](SUPABASE_SETUP.md).

## Data and privacy

Routine data is saved locally first and remains available offline. Cloud sync is optional. The app checks for conflicts before replacing a different account snapshot, and it keeps local records and backups available. Export a backup regularly; clearing site data can erase the local copy.

AI features are opt-in. Submitting a daily plan sends the selected date and the description entered for that plan; coaching sends the user's question and recent activity counts only. Routine data, check-ins, journal entries and private notes are not sent. The planner explains what is sent before submission and requires an authenticated account. The generated reply is kept in the user's account usage record for safe retries. Provider keys are kept in server-side Supabase secrets.

Push reminders are optional and device-specific. After enabling them, active required activities are sent to the browser's push service with their scheduled time and title. A signed-in account is needed to store the subscription and schedule. Browser push itself is free, but Supabase usage is subject to the project's plan quotas.

## Deploy

The app builds to static files in `dist/`. `netlify.toml` and `vercel.json` contain the build, SPA fallback, and service-worker cache settings. Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_VAPID_PUBLIC_KEY` in the hosting provider's build environment. Deploy the database migrations and Edge Functions to the same Supabase project. Set Auth redirect URLs and Edge Function secrets before inviting users. Follow [the deployment setup steps](SUPABASE_SETUP.md) and validate on a development project first.

The PWA needs HTTPS for installation and service-worker features. Open the deployed site in Safari on iPhone, let the first visit finish, then choose **Share → Add to Home Screen**. Push reminders also require browser support and notification permission.

## Checks

```sh
npm run test:unit
npm run test:e2e
```

The end-to-end suite uses Chromium with a 390 × 844 mobile viewport. It does not replace a final Safari/iOS device check.
