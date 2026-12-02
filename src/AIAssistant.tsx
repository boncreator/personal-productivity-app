import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { db, uid, type Activity, type RecordItem } from './db';
import { cloudConfigured, supabase } from './cloud';
import { dayNumber } from './logic';

type DraftActivity = {
  day: number;
  title: string;
  description: string;
  time: string;
  endTime: string | null;
  category: string;
  optional: boolean;
};
type RoutineDraft = { name: string; activities: DraftActivity[] };
type Task = 'coach' | 'routine_draft';

export default function AIAssistant({
  activities,
  records,
  date,
  onDateChange,
  onApplied,
}: {
  activities: Activity[];
  records: RecordItem[];
  date: string;
  onDateChange: (date: string) => void;
  onApplied: () => void;
}) {
  const [task, setTask] = useState<Task>('routine_draft');
  const [question, setQuestion] = useState('');
  const [consent, setConsent] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [answer, setAnswer] = useState('');
  const [draft, setDraft] = useState<RoutineDraft | null>(null);
  const [draftDate, setDraftDate] = useState('');
  const weeklySummary = useMemo(() => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 6);
    const recent = records.filter((record) => new Date(`${record.date}T12:00:00`) >= cutoff);
    return {
      recordsLast7Days: recent.length,
      completedLast7Days: recent.filter((record) => ['completed', 'minimum'].includes(record.status)).length,
      missedLast7Days: recent.filter((record) => record.status === 'missed').length,
      focusSessionsLast7Days: recent.filter((record) => record.category === 'foresite').length,
      movementSessionsLast7Days: recent.filter((record) => record.category === 'health').length,
      routineActivities: activities.length,
    };
  }, [activities, records]);

  useEffect(() => {
    if (!supabase) return;
    void supabase.auth.getSession().then(({ data }) => setSignedIn(Boolean(data.session)));
    const { data } = supabase.auth.onAuthStateChange((_event, session) => setSignedIn(Boolean(session)));
    return () => data.subscription.unsubscribe();
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !signedIn || !consent) return;
    setBusy(true);
    setError('');
    setAnswer('');
    setDraft(null);
    setConsent(false);
    const submittedDate = date;
    const requestId = crypto.randomUUID();
    const requestTimeout = AbortSignal.timeout(55000);
    try {
      const { data, error: functionError } = await supabase.functions.invoke('ai-assistant', {
        signal: requestTimeout,
        body: {
          task,
          question: question.trim(),
          context: task === 'coach' ? weeklySummary : undefined,
          planDate: task === 'routine_draft' ? submittedDate : undefined,
          requestId,
          idempotencyKey: requestId,
        },
      });
      if (functionError) {
        let explanation = functionError.message;
        if (functionError.context instanceof Response) {
          const response = functionError.context.clone();
          const responseText = await response.text().catch(() => '');
          let body: { error?: unknown } | null = null;
          try {
            body = JSON.parse(responseText);
          } catch {
            /* Gateway may return plain text. */
          }
          if (typeof body?.error === 'string') explanation = body.error;
          else if (response.status)
            explanation = `AI function failed (HTTP ${response.status}). ${responseText.slice(0, 240) || functionError.message}`;
        }
        throw new Error(explanation);
      }
      if (task === 'coach') {
        if (!data || typeof data.answer !== 'string')
          throw new Error('The AI response was incomplete. Please try again.');
        setAnswer(data.answer);
      } else {
        if (!data?.draft || typeof data.draft.name !== 'string' || !Array.isArray(data.draft.activities))
          throw new Error('The daily plan was incomplete. Please try again.');
        setDraft(data.draft as RoutineDraft);
        setDraftDate(submittedDate);
      }
    } catch (reason) {
      setError(
        requestTimeout.aborted
          ? 'The AI request took too long. Please try again.'
          : reason instanceof Error
            ? reason.message
            : 'AI request failed. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  const applyDraft = async () => {
    if (!draft) return;
    const targetDate = draftDate || date;
    const targetDay = dayNumber(targetDate);
    const dateLabel = new Date(`${targetDate}T12:00:00`).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    });
    if (
      !window.confirm(
        `Use this AI plan for ${dateLabel}? Your regular weekly routine will be skipped for this date only. Earlier check-ins are kept.`,
      )
    )
      return;
    try {
      const existing = await db.activities.toArray();
      const recurring = existing.filter(
        (activity) => activity.active && !activity.oneOffDate && activity.day === targetDay,
      );
      const sort =
        Math.max(
          -1,
          ...existing.filter((activity) => activity.day === targetDay).map((activity) => activity.sort),
        ) + 1;
      const rows = draft.activities.map((activity, index) => ({
        id: uid(),
        day: targetDay,
        oneOffDate: targetDate,
        source: 'ai' as const,
        title: activity.title,
        description: activity.description,
        time: activity.time,
        endTime: activity.endTime ?? undefined,
        category: activity.category,
        optional: activity.optional,
        active: true,
        sort: sort + index,
      }));
      await db.transaction('rw', db.activities, async () => {
        for (const activity of recurring)
          await db.activities.update(activity.id, {
            excludedDates: [...new Set([...(activity.excludedDates ?? []), targetDate])],
          });
        const previousPlans = await db.activities.where('oneOffDate').equals(targetDate).toArray();
        for (const activity of previousPlans.filter((item) => item.source === 'ai' && item.active))
          await db.activities.update(activity.id, { active: false });
        await db.activities.bulkAdd(rows);
      });
      onApplied();
      setDraft(null);
      setQuestion('');
      setConsent(false);
    } catch {
      setError('Could not save this plan. Your existing routine is unchanged; please try again.');
    }
  };

  return (
    <section className="card ai-assistant" aria-labelledby="ai-heading">
      <div className="section-head">
        <div>
          <div className="eyebrow">YOUR DAILY PLANNER</div>
          <h2 id="ai-heading">Plan today with Gemini</h2>
          <p>Tell Gemini what has changed. Review the plan before applying it.</p>
        </div>
      </div>
      {!cloudConfigured ? (
        <p>AI features need the account connection to be configured first.</p>
      ) : !signedIn ? (
        <p>
          Sign in under Settings → Your account to plan your day. AI requests are sent only when you submit
          them.
        </p>
      ) : (
        <>
          <div className="ai-task-switch" role="group" aria-label="AI task">
            <button
              className={task === 'routine_draft' ? 'selected' : ''}
              onClick={() => {
                setTask('routine_draft');
                setDraft(null);
                setAnswer('');
              }}
            >
              Plan my day
            </button>
            <button
              className={task === 'coach' ? 'selected' : ''}
              onClick={() => {
                setTask('coach');
                setDraft(null);
                setAnswer('');
              }}
            >
              Ask the coach
            </button>
          </div>
          <form className="ai-form" onSubmit={submit}>
            {task === 'routine_draft' && (
              <label htmlFor="ai-plan-date">
                Plan date{' '}
                <input
                  id="ai-plan-date"
                  type="date"
                  value={date}
                  onChange={(event) => onDateChange(event.target.value)}
                  required
                />
              </label>
            )}
            <label htmlFor="ai-question">
              {task === 'coach' ? 'What would you like help with?' : 'What does your day look like?'}
            </label>
            <textarea
              id="ai-question"
              maxLength={1600}
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder={
                task === 'coach'
                  ? 'For example: how can I make my routine easier to restart?'
                  : 'For example: I have a meeting at 10, need to collect my child at 3, and want a short workout. I’m low on energy today.'
              }
              required
            />
            <p className="ai-privacy">
              Your description is sent to Google Gemini. Your routine, check-ins, notes and journal entries
              are not sent. The generated reply is saved in an account usage record to prevent duplicate paid
              requests.
            </p>
            <label className="ai-consent">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
              />{' '}
              I understand and agree to send this request to Google Gemini.
            </label>
            <button
              className="button"
              type="submit"
              disabled={busy || !consent || question.trim().length < 3}
            >
              {busy ? 'Planning…' : task === 'coach' ? 'Ask the coach' : 'Build my day'}
            </button>
          </form>
          {error && (
            <p className="account-error" role="alert">
              {error}
            </p>
          )}
          {answer && (
            <div className="ai-answer" role="status">
              <strong>Coach</strong>
              <p>{answer}</p>
            </div>
          )}
          {draft && (
            <div className="ai-draft" aria-live="polite">
              <h3>{draft.name}</h3>
              <p>
                Review this plan. Applying it affects {dateLabelFor(draftDate || date)} only; your weekly
                routine and earlier check-ins stay intact.
              </p>
              <ul>
                {draft.activities.map((item, index) => (
                  <li key={`${item.day}-${item.time}-${index}`}>
                    {item.time}
                    {item.endTime ? `–${item.endTime}` : ''} · {item.title}
                    {item.optional ? ' · flexible' : ''}
                  </li>
                ))}
              </ul>
              <button className="button" onClick={() => void applyDraft()}>
                Use this plan
              </button>
              <button className="text-button" onClick={() => setDraft(null)}>
                Discard plan
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function dateLabelFor(date: string) {
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
}
