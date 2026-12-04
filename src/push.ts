import { cloudConfigured, requireCloud } from './cloud';
import type { Activity } from './db';

type ReminderScheduleItem = {
  activityId: string;
  title: string;
  day: number;
  time: string;
  oneOffDate?: string;
  excludedDates: string[];
};

const vapidPublicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY?.trim();
export const pushConfigured = Boolean(vapidPublicKey);
let lastSyncedSchedule = '';

function applicationServerKey(value: string) {
  const padded = value + '='.repeat((4 - (value.length % 4)) % 4);
  const decoded = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function scheduleFromActivities(activities: Activity[]): ReminderScheduleItem[] {
  return activities
    .filter((activity) => activity.active && !activity.optional)
    .map((activity) => ({
      activityId: activity.id,
      title: activity.title,
      day: activity.day,
      time: activity.time,
      oneOffDate: activity.oneOffDate,
      excludedDates: activity.excludedDates ?? [],
    }));
}

async function saveSubscription(
  subscription: PushSubscription,
  activities: Activity[],
  skipIfUnchanged = false,
) {
  const json = subscription.toJSON();
  if (!json.keys?.p256dh || !json.keys.auth)
    throw new Error('The browser returned an incomplete push subscription. Try again.');

  const cloud = requireCloud();
  const { data, error: sessionError } = await cloud.auth.getSession();
  if (sessionError) throw sessionError;
  if (!data.session) throw new Error('Sign in to manage push reminders.');
  const body = {
    action: 'subscribe',
    endpoint: subscription.endpoint,
    keys: json.keys,
    schedule: scheduleFromActivities(activities),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  const signature = `${data.session.user.id}:${JSON.stringify(body)}`;
  if (skipIfUnchanged && signature === lastSyncedSchedule) return;

  const { error } = await cloud.functions.invoke('manage-push-reminders', {
    body,
  });
  if (error) throw error;
  lastSyncedSchedule = signature;
}

export async function enablePushReminders(activities: Activity[]) {
  const cloud = requireCloud();
  const { data, error: sessionError } = await cloud.auth.getSession();
  if (sessionError) throw sessionError;
  if (!data.session) throw new Error('Sign in to enable push reminders.');
  if (!vapidPublicKey)
    throw new Error(
      'Push reminders are not configured for this deployment. Add the VAPID public key and redeploy.',
    );
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window))
    throw new Error('Push notifications are not supported by this browser.');

  const schedule = scheduleFromActivities(activities);
  if (!schedule.length) throw new Error('Add an active required routine activity before enabling reminders.');

  const permission = await Notification.requestPermission();
  if (permission !== 'granted')
    throw new Error('Notification permission was not granted. You can enable it in your browser settings.');

  const registration = await navigator.serviceWorker.ready;
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKey(vapidPublicKey),
    }));
  await saveSubscription(subscription, activities);
}

export async function refreshPushSchedule(activities: Activity[]) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  await saveSubscription(subscription, activities, true);
}

export async function disablePushReminders() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;

  if (cloudConfigured) {
    const cloud = requireCloud();
    const { data, error: sessionError } = await cloud.auth.getSession();
    if (sessionError) throw sessionError;
    if (data.session) {
      const { error } = await cloud.functions.invoke('manage-push-reminders', {
        body: { action: 'unsubscribe', endpoint: subscription.endpoint },
      });
      if (error) throw error;
    }
  }
  if (!(await subscription.unsubscribe()))
    throw new Error('The reminder was removed from your account, but this browser could not unsubscribe.');
  lastSyncedSchedule = '';
}
