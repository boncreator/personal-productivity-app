import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const publishableKey = Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_ANON_KEY')!;
const serviceKey = Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const allowedOrigins = new Set(
  (Deno.env.get('ALLOWED_ORIGINS') ?? 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function validPushEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === '443') &&
      (host === 'fcm.googleapis.com' ||
        host === 'push.services.mozilla.com' ||
        host.endsWith('.push.services.mozilla.com') ||
        host === 'web.push.apple.com' ||
        host.endsWith('.push.apple.com'))
    );
  } catch {
    return false;
  }
}

function headersFor(origin: string | null) {
  if (origin && !allowedOrigins.has(origin)) throw new Error('Origin is not allowed.');
  return {
    'Access-Control-Allow-Origin': origin ?? 'null',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    'Content-Type': 'application/json',
  };
}

function json(body: unknown, status: number, headers: Record<string, string>) {
  return new Response(JSON.stringify(body), { status, headers });
}

function validSchedule(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) return false;
  return value.every((item) => {
    if (!item || typeof item !== 'object') return false;
    const row = item as Record<string, unknown>;
    return (
      typeof row.activityId === 'string' &&
      row.activityId.length > 0 &&
      row.activityId.length <= 128 &&
      typeof row.title === 'string' &&
      row.title.trim().length > 0 &&
      row.title.length <= 120 &&
      Number.isInteger(row.day) &&
      Number(row.day) >= 1 &&
      Number(row.day) <= 7 &&
      typeof row.time === 'string' &&
      timePattern.test(row.time) &&
      (row.oneOffDate === undefined ||
        (typeof row.oneOffDate === 'string' && datePattern.test(row.oneOffDate))) &&
      Array.isArray(row.excludedDates) &&
      row.excludedDates.length <= 100 &&
      row.excludedDates.every((date) => typeof date === 'string' && datePattern.test(date))
    );
  });
}

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin');
  let headers: Record<string, string>;
  try {
    headers = headersFor(origin);
  } catch {
    return json({ error: 'Origin is not allowed.' }, 403, {
      'Content-Type': 'application/json',
      Vary: 'Origin',
    });
  }
  if (request.method === 'OPTIONS') return new Response('ok', { headers });
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, headers);

  const authorization = request.headers.get('Authorization');
  const token = authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return json({ error: 'Sign in to manage push reminders.' }, 401, headers);

  try {
    const authClient = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: authError } = await authClient.auth.getUser(token);
    if (authError || !userData.user)
      return json({ error: 'Your session has expired. Sign in again.' }, 401, headers);
    const body = await request.json();
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    if (body?.action === 'unsubscribe') {
      if (!validPushEndpoint(body.endpoint)) return json({ error: 'Invalid push endpoint.' }, 400, headers);
      const { error } = await admin
        .from('push_subscriptions')
        .delete()
        .eq('user_id', userData.user.id)
        .eq('endpoint', body.endpoint);
      if (error) throw error;
      return json({ ok: true }, 200, headers);
    }

    if (
      body?.action !== 'subscribe' ||
      !validPushEndpoint(body.endpoint) ||
      typeof body.keys?.p256dh !== 'string' ||
      typeof body.keys?.auth !== 'string' ||
      body.keys.p256dh.length > 256 ||
      body.keys.auth.length > 256 ||
      typeof body.timezone !== 'string' ||
      body.timezone.length > 100 ||
      !validSchedule(body.schedule)
    ) {
      return json({ error: 'Invalid push reminder details.' }, 400, headers);
    }
    try {
      new Intl.DateTimeFormat('en', { timeZone: body.timezone });
    } catch {
      return json({ error: 'Invalid time zone.' }, 400, headers);
    }

    const { error } = await admin.from('push_subscriptions').upsert(
      {
        user_id: userData.user.id,
        endpoint: body.endpoint,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
        timezone: body.timezone,
        schedule: body.schedule,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'endpoint' },
    );
    if (error) throw error;
    return json({ ok: true }, 200, headers);
  } catch (error) {
    console.error('Push reminder update failed:', error);
    return json({ error: 'Could not update push reminders. Please try again.' }, 500, headers);
  }
});
