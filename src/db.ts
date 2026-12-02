import Dexie, { type Table } from 'dexie';

export type Activity = {
  id: string;
  day: number;
  oneOffDate?: string;
  excludedDates?: string[];
  source?: 'manual' | 'ai';
  title: string;
  description: string;
  time: string;
  endTime?: string;
  category: string;
  optional?: boolean;
  active: boolean;
  sort: number;
};
export type RecordItem = {
  id: string;
  date: string;
  activityId: string;
  title: string;
  category?: string;
  status: 'completed' | 'missed' | 'skipped' | 'minimum';
  completedAt?: string;
  duration?: number;
  notes?: string;
};
export type Entry = { id: string; date: string; type: string; [key: string]: any };
export type Setting = { id: string; [key: string]: any };

export class RhythmDB extends Dexie {
  activities!: Table<Activity, string>;
  records!: Table<RecordItem, string>;
  entries!: Table<Entry, string>;
  settings!: Table<Setting, string>;
  constructor(name = 'foresite-rhythm') {
    super(name);
    this.version(1).stores({
      activities: 'id,day,active,sort',
      records: 'id,date,activityId,[date+activityId]',
      entries: 'id,date,type,weekStart,status',
      settings: 'id',
    });
    this.version(2)
      .stores({
        activities: 'id,day,active,sort',
        records: 'id,date,activityId,[date+activityId]',
        entries: 'id,date,type,weekStart,status,goalType',
        settings: 'id',
      })
      .upgrade(async (t) => {
        await t.table('settings').put({ id: 'app', theme: 'dark', notificationsEnabled: false });
      });
    this.version(3).stores({
      activities: 'id,day,oneOffDate,active,sort,category',
      records: 'id,date,activityId,[date+activityId],category,status',
      entries: 'id,date,type,weekStart,status,goalType',
      settings: 'id',
    });
  }
}
export const db = new RhythmDB();
const weekdayRows: [string, string, string, string, boolean?][] = [
  ['07:00', 'Start the day', 'Begin with a small, repeatable morning routine.', 'wellbeing'],
  ['07:30', 'Movement', 'Choose a form of movement that suits your day.', 'health'],
  ['08:00', 'Get ready', 'Prepare for the day ahead.', 'wellbeing'],
  ['09:00', 'Focus block', 'Work on one important task without distractions.', 'foresite'],
  ['10:30', 'Break', 'Step away and reset.', 'wellbeing', true],
  ['11:00', 'Work or study', 'Continue with your planned priorities.', 'work'],
  ['13:00', 'Lunch', 'Take time to eat and recharge.', 'wellbeing'],
  ['14:00', 'Learning block', 'Spend time building a useful skill.', 'learning', true],
  ['16:00', 'Wrap up', 'Capture progress and note what comes next.', 'planning'],
  ['18:00', 'Personal time', 'Make room for rest, friends, or family.', 'wellbeing'],
  ['20:30', 'Plan tomorrow', 'Choose a few priorities for the next day.', 'planning'],
  ['21:00', 'Wind down', 'Make space for a restful evening.', 'wellbeing'],
];
const endTimes: Record<number, Record<number, string>> = {
  1: { 1: '08:00', 3: '10:30', 7: '16:00', 10: '21:00' },
  2: { 1: '08:00', 3: '10:30', 7: '16:00', 10: '21:00' },
  3: { 1: '08:00', 3: '10:30', 7: '16:00', 10: '21:00' },
  4: { 1: '08:00', 3: '10:30', 7: '16:00', 10: '21:00' },
  5: { 1: '08:00', 3: '10:30', 7: '16:00', 10: '21:00' },
  6: { 1: '10:00', 2: '12:00', 3: '15:00', 4: '17:00' },
  7: { 1: '12:00', 2: '14:00', 3: '15:00' },
};
const weekendRows: Record<number, [string, string, string, string][]> = {
  6: [
    ['08:00', 'Easy start', 'Ease into the weekend.', 'wellbeing'],
    ['09:00', 'Movement', 'Choose an activity you enjoy.', 'health'],
    ['10:00', 'Focus block', 'Make progress on a personal priority.', 'foresite'],
    ['12:00', 'Lunch and rest', 'Take a proper break.', 'wellbeing'],
    ['14:00', 'Home and life admin', 'Handle a few practical tasks.', 'work'],
    ['16:00', 'Open time', 'Keep this time flexible.', 'wellbeing'],
  ],
  7: [
    ['08:00', 'Rest', 'Keep the morning open for recovery.', 'wellbeing'],
    ['13:00', 'Weekly review', 'Notice what worked and what needs to change.', 'planning'],
    ['14:00', 'Learning block', 'Spend time on a skill or subject you care about.', 'learning'],
    ['16:00', 'Prepare for the week', 'Make the next few days easier.', 'planning'],
    ['21:00', 'Wind down', 'Give yourself room to recover.', 'wellbeing'],
  ],
};
export function buildDefaultRoutine(day: number): Activity[] {
  if (day >= 1 && day <= 5)
    return weekdayRows.map((r, i) => ({
      id: `d${day}-${i}`,
      day,
      title: r[1],
      description: r[2],
      time: r[0],
      endTime: endTimes[day]?.[i],
      category: r[3],
      optional: r[4] ?? false,
      active: !(day === 5 && i === 10),
      sort: i,
    }));
  return (weekendRows[day] || []).map((r, i) => ({
    id: `d${day}-${i}`,
    day,
    title: r[1],
    description: r[2],
    time: r[0],
    endTime: endTimes[day]?.[i],
    category: r[3],
    optional: false,
    active: true,
    sort: i,
  }));
}
export async function seed() {
  if (await db.activities.count()) return;
  await db.activities.bulkAdd(Array.from({ length: 7 }, (_, i) => buildDefaultRoutine(i + 1)).flat());
  await db.settings.put({ id: 'app', theme: 'dark', notificationsEnabled: false, reminders: {} });
}
export const iso = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const weekStart = (date: string) => {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return iso(d);
};
export const uid = () => crypto.randomUUID();
