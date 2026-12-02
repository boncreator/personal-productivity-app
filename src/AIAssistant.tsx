import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { CalendarDays, Check, ChevronRight, MessageCircle, ShieldCheck, Sparkles } from 'lucide-react';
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
      <div className="ai-header">
        <div className="ai-title-mark" aria-hidden="true">
          <Sparkles size={20} />
        </div>
        <div className="ai-heading-copy">
          <div className="eyebrow">YOUR DAILY PLANNER</div>
          <h2 id="ai-heading">Make a plan for the day you actually have.</h2>
          <p>Share what’s changed. Gemini will shape a draft around your time and energy.</p>
        </div>
        <span className="ai-powered"><span /> Powered by Gemini</span>
      </div>
      {!cloudConfigured ? (
        <div className="ai-state"><p>AI planning needs an account connection first.</p></div>
      ) : !signedIn ? (
        <div className="ai-state">
          <p>
          Sign in under Settings → Your account to plan your day. AI requests are sent only when you submit
          them.
          </p>
        </div>
      ) : (
        <div className="ai-layout">
          <div className="ai-main">
          <div className="ai-task-switch" role="group" aria-label="Choose an AI task">
            <button
              type="button"
              className={task === 'routine_draft' ? 'selected' : ''}
              aria-pressed={task === 'routine_draft'}
              onClick={() => {
                setTask('routine_draft');
                setDraft(null);
                setAnswer('');
              }}
            >
              <CalendarDays size={17} />
              <span><strong>Plan my day</strong><small>Build a schedule for today</small></span>
            </button>
            <button
              type="button"
              className={task === 'coach' ? 'selected' : ''}
              aria-pressed={task === 'coach'}
              onClick={() => {
                setTask('coach');
                setDraft(null);
                setAnswer('');
              }}
            >
              <MessageCircle size={17} />
              <span><strong>Ask the coach</strong><small>Get help with a challenge</small></span>
            </button>
          </div>
          <form className="ai-form" onSubmit={submit}>
            {task === 'routine_draft' && (
              <label className="ai-date-field" htmlFor="ai-plan-date">
                <span><CalendarDays size={15} /> Plan for</span>
                <input
                  id="ai-plan-date"
                  type="date"
                  value={date}
                  onChange={(event) => onDateChange(event.target.value)}
                  required
                />
              </label>
            )}
            <label className="ai-question-label" htmlFor="ai-question">
              {task === 'coach' ? 'What would you like help with?' : 'What’s on your plate?'}
              <span>{task === 'coach' ? 'Describe what you’re working through.' : 'Add appointments, priorities, energy levels, or anything that changed.'}</span>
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
              rows={5}
              required
            />
            <div className="ai-privacy"><ShieldCheck size={16} /><p>Your message goes to Gemini. Your routine, check-ins, notes, and journal entries stay private.</p></div>
            <div className="ai-submit-row">
              <label className="ai-consent">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(event) => setConsent(event.target.checked)}
                />
                <span>I agree to send this message to Google Gemini.</span>
              </label>
              <button
                className="button ai-submit"
                type="submit"
                disabled={busy || !consent || question.trim().length < 3}
              >
                {busy ? 'Planning…' : task === 'coach' ? 'Ask the coach' : 'Build my day'}
                {!busy && <ChevronRight size={16} />}
              </button>
            </div>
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
              <div className="ai-draft-head">
                <div><div className="eyebrow">YOUR DRAFT</div><h3>{draft.name}</h3></div>
                <span>{dateLabelFor(draftDate || date)}</span>
              </div>
              <p>Review the details. Applying this plan changes this date only; your weekly routine stays intact.</p>
              <ul className="ai-activity-list">
                {draft.activities.map((item, index) => (
                  <li key={`${item.day}-${item.time}-${index}`}>
                    <span className="ai-activity-time">{item.time}{item.endTime ? `–${item.endTime}` : ''}</span>
                    <span className="ai-activity-copy"><strong>{item.title}</strong><small>{item.description}</small></span>
                    {item.optional && <span className="ai-flexible">Flexible</span>}
                  </li>
                ))}
              </ul>
              <div className="ai-draft-actions">
                <button className="button" onClick={() => void applyDraft()}><Check size={15} /> Use this plan</button>
                <button className="text-button" onClick={() => setDraft(null)}>Discard draft</button>
              </div>
            </div>
          )}
          </div>
          <aside className="ai-guide" aria-label="Planning guidance">
            <div className="ai-guide-mark"><Sparkles size={17} /></div>
            <div className="eyebrow">A LITTLE GUIDANCE</div>
            <h3>Real life belongs in the plan.</h3>
            <p>Tell us what’s fixed, what matters most, and how much energy you have. The draft is yours to review and adjust.</p>
            <div className="ai-guide-divider" />
            <div className="ai-guide-steps">
              <div><span>01</span><p>Describe the day ahead</p></div>
              <div><span>02</span><p>Review your draft</p></div>
              <div><span>03</span><p>Apply only if it feels right</p></div>
            </div>
          </aside>
        </div>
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
