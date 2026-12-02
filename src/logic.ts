import type { Activity, Entry, RecordItem } from './db';

export const dayNumber = (date: string) => ((new Date(`${date}T12:00:00`).getDay() + 6) % 7) + 1;
export const occursOnDate = (activity: Activity, date: string) =>
  activity.active &&
  activity.day === dayNumber(date) &&
  (!activity.oneOffDate || activity.oneOffDate === date) &&
  !activity.excludedDates?.includes(date);
export const dateOffset = (date: string, offset: number) => {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/** Return a new list in clock order; retain the saved order for equal start times. */
export function sortActivitiesByTime<T extends Pick<Activity, 'time' | 'sort'>>(activities: T[]): T[] {
  return [...activities].sort((a, b) => a.time.localeCompare(b.time) || a.sort - b.sort);
}
export const dailyProgress = (activities: Activity[], records: RecordItem[], date: string) => {
  const scheduled = activities.filter((a) => occursOnDate(a, date) && !a.optional);
  const done = scheduled.filter((a) =>
    records.some(
      (r) => r.date === date && r.activityId === a.id && ['completed', 'minimum'].includes(r.status),
    ),
  ).length;
  return scheduled.length ? Math.round((done / scheduled.length) * 100) : 0;
};
export function activityRate(
  records: RecordItem[],
  activities: Activity[],
  match: (a: Activity) => boolean,
  daysBack: number,
  today: string,
) {
  let done = 0,
    total = 0;
  for (let n = 1; n <= daysBack; n++) {
    const date = dateOffset(today, -n);
    for (const a of activities.filter((x) => occursOnDate(x, date) && !x.optional && match(x))) {
      const r = records.find((x) => x.date === date && x.activityId === a.id);
      if (!r || r.status === 'skipped') continue;
      total++;
      if (['completed', 'minimum'].includes(r.status)) done++;
    }
  }
  return total ? Math.round((done / total) * 100) : null;
}
export function scheduledStreak(
  records: RecordItem[],
  activities: Activity[],
  today: string,
  now = new Date(),
) {
  let count = 0;
  for (let n = 0; n < 365; n++) {
    const date = dateOffset(today, -n),
      scheduled = activities.filter((a) => occursOnDate(a, date) && a.category === 'foresite');
    if (!scheduled.length) continue;
    const happened = scheduled.every((a) =>
      records.some(
        (r) => r.date === date && r.activityId === a.id && ['completed', 'minimum'].includes(r.status),
      ),
    );
    if (happened) {
      count++;
      continue;
    }
    if (
      n === 0 &&
      scheduled.some(
        (a) =>
          a.time > `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      )
    )
      continue;
    break;
  }
  return count;
}
type HabitDefinition = {
  id: string;
  name: string;
  match: (a: Activity) => boolean;
  entry?: (e: Entry) => boolean;
};
export const HABITS: HabitDefinition[] = [
  { id: 'wake', name: 'Start of day', match: (a: Activity) => /start the day|wake up/i.test(a.title) },
  { id: 'movement', name: 'Movement', match: (a: Activity) => a.category === 'health' },
  { id: 'foresite', name: 'Focus sessions', match: (a: Activity) => a.category === 'foresite' },
  { id: 'learning', name: 'Learning', match: (a: Activity) => a.category === 'learning' },
  {
    id: 'planning',
    name: 'Planning',
    match: (a: Activity) => a.category === 'planning' || /plan/i.test(a.title),
  },
  {
    id: 'sleep',
    name: 'Rest and wind down',
    match: (a: Activity) => a.category === 'wellbeing' && /rest|wind down|sleep/i.test(a.title),
  },
];
export function getHabitStats(
  records: RecordItem[],
  activities: Activity[],
  entries: Entry[],
  today: string,
) {
  return HABITS.map((h) => {
    const dates = Array.from({ length: 365 }, (_, i) => dateOffset(today, i - 364));
    const daily = dates.map((date) => {
      const scheduled = activities.filter((a) => occursOnDate(a, date) && !a.optional && h.match(a));
      const matchingEntries = entries.filter((e) => e.date === date && h.entry?.(e));
      const matched = records.filter((r) => r.date === date && scheduled.some((a) => a.id === r.activityId));
      const done =
        matched.some((r) => r.status === 'completed' || r.status === 'minimum') || matchingEntries.length > 0;
      const missed = matched.some((r) => r.status === 'missed');
      const skipped = matched.length > 0 && matched.every((r) => r.status === 'skipped');
      return {
        date,
        scheduled: scheduled.length > 0,
        done,
        missed,
        skipped,
        logged: matched.length > 0 || matchingEntries.length > 0,
        sessions:
          matched.filter((r) => r.status === 'completed' || r.status === 'minimum').length +
          matchingEntries.length,
      };
    });
    const rate = (span: number) => {
      const range = daily.slice(-span);
      const tracked = range.filter((d) => (d.logged && !d.skipped) || d.missed);
      return tracked.length
        ? Math.round((tracked.filter((d) => d.done).length / tracked.length) * 100)
        : null;
    };
    let longest = 0,
      run = 0;
    for (const d of daily) {
      if (!d.scheduled) continue;
      if (d.done) {
        run++;
        longest = Math.max(longest, run);
      } else if (d.logged || d.missed) run = 0;
    }
    let current = 0;
    for (const d of [...daily].reverse()) {
      if (!d.scheduled) continue;
      if (d.date === today && !d.logged) {
        const task = activities.find((a) => occursOnDate(a, today) && h.match(a));
        if (
          task &&
          task.time >
            `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}`
        )
          continue;
      }
      if (d.done) {
        current++;
        continue;
      }
      if (d.logged || d.missed) break;
    }
    const completedSessions = daily.reduce((n, d) => n + d.sessions, 0);
    return {
      id: h.id,
      name: h.name,
      currentStreak: current,
      longestStreak: longest,
      weeklyRate: rate(7),
      monthlyRate: rate(30),
      completedSessions,
    };
  });
}

export type Recommendation = {
  ruleId: string;
  title: string;
  message: string;
  reason: string;
  priority: number;
};
export const RECOMMENDATION_THRESHOLDS = {
  focusMissedSessions: 3,
  sleepMissesInThirtyDays: 4,
  movementMissesInSevenDays: 2,
  learningMissesInThirtyDays: 3,
  burnoutRateDrop: 0.2,
  burnoutMissedActivities: 3,
} as const;
const goals: [string, number][] = [
  ['foresite', 5],
  ['study', 3],
  ['movement', 3],
  ['review', 1],
];
export function makeRecommendation(
  records: RecordItem[],
  activities: Activity[],
  entries: Entry[],
  today: string,
): Recommendation {
  const expected = (activity: Activity, date: string) => occursOnDate(activity, date) && !activity.optional;
  const occurrence = (a: Activity, date: string) =>
    records.find((r) => r.date === date && r.activityId === a.id);
  const isDone = (r?: RecordItem) => !!r && ['completed', 'minimum'].includes(r.status);
  const days = (n: number) => Array.from({ length: n }, (_, i) => dateOffset(today, -i));
  const scheduledStats = (span: number) => {
    let done = 0,
      total = 0,
      missed = 0;
    for (const date of days(span))
      for (const a of activities.filter((x) => expected(x, date))) {
        const record = occurrence(a, date);
        if (date === today && !record) continue;
        if (record?.status === 'skipped') continue;
        if (!isDone(record) && record?.status !== 'missed') continue;
        total++;
        if (isDone(record)) done++;
        else missed++;
      }
    return { done, total, missed, rate: total ? done / total : 1 };
  };
  const stats7 = scheduledStats(7),
    stats30 = scheduledStats(30);
  const focusDates = days(8)
    .filter((date) => activities.some((a) => expected(a, date) && a.category === 'foresite'))
    .slice(0, RECOMMENDATION_THRESHOLDS.focusMissedSessions);
  const threeFocusMisses =
    focusDates.length === RECOMMENDATION_THRESHOLDS.focusMissedSessions &&
    focusDates.every((date) =>
      activities
        .filter((a) => expected(a, date) && a.category === 'foresite')
        .every((a) => occurrence(a, date)?.status === 'missed'),
    );
  const sleepMisses = days(30).reduce(
    (n, date) =>
      n +
      activities
        .filter(
          (a) =>
            occursOnDate(a, date) && (/sleep|early night|wind down/i.test(a.title) || a.category === 'sleep'),
        )
        .filter((a) => {
          const r = occurrence(a, date);
          return date !== today && r?.status === 'missed';
        }).length,
    0,
  );
  const movementMisses = days(7).reduce(
    (n, date) =>
      n +
      activities
        .filter((a) => expected(a, date) && a.category === 'health')
        .filter((a) => {
          const r = occurrence(a, date);
          return date !== today && r?.status === 'missed';
        }).length,
    0,
  );
  const learningMisses = days(30).reduce(
    (n, date) =>
      n +
      activities
        .filter((a) => occursOnDate(a, date) && a.category === 'learning')
        .filter((a) => {
          const r = occurrence(a, date);
          return date !== today && r?.status === 'missed';
        }).length,
    0,
  );
  const weekStart = (date: string) => {
    const d = new Date(`${date}T12:00:00`);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const week = weekStart(today),
    weekEntries = entries.filter((e) => (e.weekStart || weekStart(e.date)) === week);
  const count = (type: string) => weekEntries.filter((e) => e.type === type || e.goalType === type).length;
  const targetAchievement = goals.every(([type, target]) => count(type) >= target);
  if (sleepMisses >= RECOMMENDATION_THRESHOLDS.sleepMissesInThirtyDays)
    return {
      ruleId: 'sleep',
      title: 'Make room for recovery.',
      message:
        'Your evening routine may be too demanding. Consider reducing evening activities and protecting your wind-down time.',
      reason: `${sleepMisses} scheduled sleep routines were missed in the last 30 days.`,
      priority: 1,
    };
  if (
    stats7.rate < stats30.rate - RECOMMENDATION_THRESHOLDS.burnoutRateDrop &&
    stats7.missed >= RECOMMENDATION_THRESHOLDS.burnoutMissedActivities
  )
    return {
      ruleId: 'burnout',
      title: 'Ease the pace this week.',
      message:
        'Your current schedule may be too demanding. Reduce optional activities and protect your rest time.',
      reason: `Scheduled completion fell from ${Math.round(stats30.rate * 100)}% over 30 days to ${Math.round(stats7.rate * 100)}% over 7 days.`,
      priority: 1,
    };
  if (threeFocusMisses)
    return {
      ruleId: 'focus',
      title: 'Make focus easier to return to.',
      message:
        'Your focus sessions have been hard to start. Try a shorter session or move the block to a time that fits better.',
      reason: 'Three planned focus sessions were missed.',
      priority: 2,
    };
  if (stats7.missed >= 4)
    return {
      ruleId: 'routine',
      title: 'Give your routine more breathing room.',
      message:
        'Several scheduled activities were missed this week. Consider removing optional commitments and protecting your rest time.',
      reason: `${stats7.missed} scheduled activities were missed or left incomplete in the last 7 days.`,
      priority: 3,
    };
  if (movementMisses >= RECOMMENDATION_THRESHOLDS.movementMissesInSevenDays)
    return {
      ruleId: 'movement',
      title: 'Make movement easier to fit in.',
      message: 'Try a shorter walk or stretch, or choose a time that gives your day more room.',
      reason: `${movementMisses} scheduled movement sessions were missed this week.`,
      priority: 4,
    };
  if (learningMisses >= RECOMMENDATION_THRESHOLDS.learningMissesInThirtyDays)
    return {
      ruleId: 'learning',
      title: 'Give learning a smaller start.',
      message: 'Try a shorter session or connect the session to one question you want to answer.',
      reason: `${learningMisses} scheduled learning sessions were missed over the last 30 days.`,
      priority: 6,
    };
  if (targetAchievement)
    return {
      ruleId: 'stretch',
      title: 'You kept the promises you made.',
      message: 'You achieved your weekly targets. Keep the pace sustainable or leave room to rest.',
      reason: 'Every weekly target has been reached.',
      priority: 7,
    };
  return {
    ruleId: 'steady',
    title: 'Keep the next step small.',
    message: 'Choose one clear task for your next focus session and leave a note about where to pick up.',
    reason: stats30.total
      ? `${Math.round(stats30.rate * 100)}% of scheduled activity was completed or intentionally kept light over 30 days.`
      : 'Your records are just getting started; recommendations will adapt as you log activity.',
    priority: 8,
  };
}

export function validateBackup(value: unknown): value is {
  formatVersion: number;
  activities: Activity[];
  records: RecordItem[];
  entries: Entry[];
  settings: { id: string }[];
} {
  if (!value || typeof value !== 'object') return false;
  const x = value as any;
  const keys = ['activities', 'records', 'entries', 'settings'];
  if (x.formatVersion !== 1 || !keys.every((k) => Array.isArray(x[k]) && x[k].length <= 50_000)) return false;
  const unique = (rows: any[]) =>
    rows.every((r) => r && typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 200) &&
    new Set(rows.map((r) => r.id)).size === rows.length;
  return (
    unique(x.activities) &&
    x.activities.every(
      (a: any) =>
        Number.isInteger(a.day) &&
        a.day >= 1 &&
        a.day <= 7 &&
        typeof a.title === 'string' &&
        a.title.length <= 200 &&
        typeof a.description === 'string' &&
        a.description.length <= 4000 &&
        /^\d{2}:\d{2}$/.test(a.time) &&
        typeof a.category === 'string' &&
        a.category.length <= 80 &&
        typeof a.active === 'boolean' &&
        (a.oneOffDate === undefined || /^\d{4}-\d{2}-\d{2}$/.test(a.oneOffDate)) &&
        (a.excludedDates === undefined ||
          (Array.isArray(a.excludedDates) &&
            a.excludedDates.every((d: unknown) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))) &&
        (a.source === undefined || ['manual', 'ai'].includes(a.source)) &&
        typeof a.sort === 'number',
    ) &&
    unique(x.records) &&
    x.records.every(
      (r: any) =>
        /^\d{4}-\d{2}-\d{2}$/.test(r.date) &&
        typeof r.activityId === 'string' &&
        typeof r.title === 'string' &&
        r.title.length <= 300 &&
        ['completed', 'missed', 'skipped', 'minimum'].includes(r.status) &&
        (!r.notes || (typeof r.notes === 'string' && r.notes.length <= 4000)),
    ) &&
    unique(x.entries) &&
    x.entries.every((e: any) => typeof e.type === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date)) &&
    unique(x.settings)
  );
}
