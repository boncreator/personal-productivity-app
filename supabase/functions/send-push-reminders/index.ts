import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

type ScheduleItem = {
  activityId: string;
  title: string;
  day: number;
  time: string;
  oneOffDate?: string;
  excludedDates: string[];
};
type PushSubscriptionRow = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  timezone: string;
  schedule: ScheduleItem[];
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const serviceKey = Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const cronSecret = Deno.env.get('PUSH_CRON_SECRET');
const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
const vapidSubject = Deno.env.get('VAPID_SUBJECT');

function localClock(timezone: string, now: Date) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: timezone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const day = values.weekday
    ? ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 } as Record<string, number>)[values.weekday]
    : undefined;
  if (!day || !values.year || !values.month || !values.day || !values.hour || !values.minute)
    throw new Error('Could not read the local time.');
  return {
    day,
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
  };
}

function dueNow(schedule: ScheduleItem, day: number, date: string, time: string) {
  if (schedule.excludedDates?.includes(date)) return false;
  if (schedule.time !== time) return false;
  if (schedule.oneOffDate) return schedule.oneOffDate === date;
  return schedule.day === day;
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return new Response('Method not allowed.', { status: 405 });
  if (!cronSecret || request.headers.get('x-cron-secret') !== cronSecret)
    return new Response('Unauthorized.', { status: 401 });
  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject)
    return new Response('Push delivery is not configured.', { status: 503 });

  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: subscriptions, error } = await admin
    .from('push_subscriptions')
    .select('id, endpoint, p256dh, auth, timezone, schedule');
  if (error) {
    console.error('Could not load push subscriptions:', error);
    return new Response('Could not load push subscriptions.', { status: 500 });
  }

  let sent = 0;
  const now = new Date();
  for (const row of (subscriptions ?? []) as PushSubscriptionRow[]) {
    let clocks: ReturnType<typeof localClock>[];
    try {
      clocks = [localClock(row.timezone, new Date(now.getTime() - 60_000)), localClock(row.timezone, now)];
    } catch (reason) {
      console.error(`Invalid time zone for push subscription ${row.id}:`, reason);
      continue;
    }

    for (const reminder of row.schedule ?? []) {
      const clock = clocks.find(({ day, date, time }) => dueNow(reminder, day, date, time));
      if (!clock) continue;
      const { error: claimError } = await admin.from('push_reminder_deliveries').insert({
        subscription_id: row.id,
        activity_id: reminder.activityId,
        local_date: clock.date,
      });
      if (claimError?.code === '23505') continue;
      if (claimError) {
        console.error('Could not claim push reminder delivery:', claimError);
        continue;
      }

      try {
        await webpush.sendNotification(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
          JSON.stringify({
            title: `Time for ${reminder.title}`,
            body: 'Your routine has a scheduled activity now.',
            url: '/',
            tag: `foresite-${reminder.activityId}`,
          }),
          { TTL: 3600 },
        );
        sent++;
      } catch (reason) {
        const statusCode =
          typeof reason === 'object' && reason && 'statusCode' in reason ? Number(reason.statusCode) : 0;
        if (statusCode === 404 || statusCode === 410) {
          await admin.from('push_subscriptions').delete().eq('id', row.id);
        } else {
          await admin
            .from('push_reminder_deliveries')
            .delete()
            .eq('subscription_id', row.id)
            .eq('activity_id', reminder.activityId)
            .eq('local_date', clock.date);
        }
        console.error(`Push delivery failed for subscription ${row.id}:`, reason);
      }
    }
  }

  return Response.json({ sent });
});
