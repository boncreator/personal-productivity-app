import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { db } from './db';
import {
  cloudConfigured,
  getCloudSnapshot,
  requireCloud,
  saveCloudSnapshot,
  snapshotHash,
  supabase,
  type CloudSnapshot,
  type LocalSnapshot,
} from './cloud';

type AuthMode = 'signIn' | 'signUp' | 'reset' | 'newPassword';

async function readLocal(): Promise<LocalSnapshot> {
  const [activities, records, entries, settings] = await Promise.all([
    db.activities.toArray(),
    db.records.toArray(),
    db.entries.toArray(),
    db.settings.toArray(),
  ]);
  return { activities, records, entries, settings };
}

function hasLocalData(snapshot: LocalSnapshot) {
  return (
    snapshot.activities.length +
      snapshot.records.length +
      snapshot.entries.length +
      snapshot.settings.length >
    0
  );
}

function hasLocalContent(snapshot: LocalSnapshot) {
  return snapshot.activities.length + snapshot.records.length + snapshot.entries.length > 0;
}

const baselineKey = (userId: string) => `foresite-sync-baseline:${userId}`;

function downloadSnapshot(snapshot: LocalSnapshot, name: string) {
  const backup = { formatVersion: 1, appVersion: '1.0.0', exportedAt: new Date().toISOString(), ...snapshot };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `foresite-${name}-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function replaceLocal(snapshot: LocalSnapshot) {
  await db.transaction('rw', db.activities, db.records, db.entries, db.settings, async () => {
    await db.activities.clear();
    await db.records.clear();
    await db.entries.clear();
    await db.settings.clear();
    await db.activities.bulkPut(snapshot.activities);
    await db.records.bulkPut(snapshot.records);
    await db.entries.bulkPut(snapshot.entries);
    await db.settings.bulkPut(snapshot.settings);
  });
  window.dispatchEvent(new Event('local-data-changed'));
}

export default function CloudAccount({
  visible,
  onLocalChange,
}: {
  visible: boolean;
  onLocalChange: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<AuthMode>('signIn');
  const [userEmail, setUserEmail] = useState('');
  const [userId, setUserId] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState<number | null>(null);
  const [remote, setRemote] = useState<CloudSnapshot | null>(null);
  const [localHasData, setLocalHasData] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [backupDownloaded, setBackupDownloaded] = useState(false);
  const [accountBackupDownloaded, setAccountBackupDownloaded] = useState(false);
  const [deleteEmail, setDeleteEmail] = useState('');
  const syncRunning = useRef(false);
  const suppressChange = useRef(false);

  useEffect(() => {
    if (!supabase) return;
    let alive = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (alive) {
        setUserEmail(data.session?.user.email || '');
        setUserId(data.session?.user.id || '');
      }
    });
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      setUserEmail(session?.user.email || '');
      setUserId(session?.user.id || '');
      if (event === 'PASSWORD_RECOVERY') setMode('newPassword');
      if (!session) {
        setRemote(null);
        setRevision(null);
        setResolved(false);
      }
    });
    return () => {
      alive = false;
      data.subscription.unsubscribe();
    };
  }, []);

  const setFailure = (reason: unknown) => {
    setError(reason instanceof Error ? reason.message : 'Something went wrong. Please try again.');
    setMessage('');
  };

  const inspectAccount = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    setResolved(false);
    setBackupDownloaded(false);
    setAccountBackupDownloaded(false);
    try {
      const [cloudSnapshot, local] = await Promise.all([getCloudSnapshot(), readLocal()]);
      const localExists = hasLocalData(local);
      const localHash = await snapshotHash(local);
      const cloudHash = cloudSnapshot ? await snapshotHash(cloudSnapshot.payload) : null;
      const baseline = userId ? localStorage.getItem(baselineKey(userId)) : null;
      setRemote(cloudSnapshot);
      setRevision(cloudSnapshot?.revision ?? 0);
      setLocalHasData(localExists);
      if (!cloudSnapshot && !localExists) {
        setResolved(true);
        setMessage('Your account is ready. Your data stays on this device until you choose to sync it.');
      } else if (cloudSnapshot && (!localExists || !hasLocalContent(local) || localHash === baseline)) {
        suppressChange.current = true;
        await replaceLocal(cloudSnapshot.payload);
        onLocalChange();
        setLocalHasData(hasLocalData(cloudSnapshot.payload));
        setResolved(true);
        if (userId && cloudHash) localStorage.setItem(baselineKey(userId), cloudHash);
        setMessage(localExists ? 'Updated this device with the latest account data.' : 'Your account data is now available on this device.');
      } else if (cloudSnapshot) {
        if (localHash === cloudHash) {
          setResolved(true);
          if (userId && cloudHash) localStorage.setItem(baselineKey(userId), cloudHash);
          setMessage('This device already matches your account copy.');
        } else {
          setMessage('This device and your account both have data. Choose which copy to keep.');
        }
      } else {
        setMessage('Local data is ready to copy to your account. Your local copy will remain here.');
      }
    } catch (reason) {
      setFailure(reason);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!userEmail || !cloudConfigured) return;
    void inspectAccount();
    // An account switch always needs an explicit local/cloud comparison.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const authSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const auth = requireCloud().auth;
      if (mode === 'signUp') {
        const { error: authError } = await auth.signUp({
          email,
          password,
          options: { emailRedirectTo: window.location.origin },
        });
        if (authError) throw authError;
        setMessage('Check your email for the confirmation link, then sign in.');
      } else if (mode === 'signIn') {
        const { error: authError } = await auth.signInWithPassword({ email, password });
        if (authError) throw authError;
        setPassword('');
      } else if (mode === 'reset') {
        const { error: authError } = await auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/`,
        });
        if (authError) throw authError;
        setMessage('If that address has an account, a password reset link is on its way.');
      } else {
        const { error: authError } = await auth.updateUser({ password });
        if (authError) throw authError;
        setPassword('');
        setMode('signIn');
        setMessage('Your password has been changed.');
      }
    } catch (reason) {
      setFailure(reason);
    } finally {
      setBusy(false);
    }
  };

  const pushLocal = async (replaceCurrent = false) => {
    if (syncRunning.current) return;
    syncRunning.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      let baseRevision = revision ?? 0;
      if (replaceCurrent) {
        const latest = await getCloudSnapshot();
        if ((latest?.revision ?? 0) !== (remote?.revision ?? 0)) {
          setRemote(latest);
          setRevision(latest?.revision ?? 0);
          setResolved(false);
          setAccountBackupDownloaded(false);
          setMessage(
            'The account copy changed since you reviewed it. Download the latest account backup before replacing it.',
          );
          return;
        }
        baseRevision = latest?.revision ?? 0;
      }
      const payload = await readLocal();
      const sourceKey = localStorage.getItem('foresite-sync-source') || crypto.randomUUID();
      localStorage.setItem('foresite-sync-source', sourceKey);
      const pending = JSON.parse(localStorage.getItem('foresite-sync-request') || 'null') as {
        hash: string;
        id: string;
      } | null;
      const hash = await snapshotHash(payload);
      const request = pending?.hash === hash ? pending : { hash, id: crypto.randomUUID() };
      localStorage.setItem('foresite-sync-request', JSON.stringify(request));
      const { result, sourceHash } = await saveCloudSnapshot(payload, baseRevision, request.id, sourceKey);
      setRevision(result.revision);
      if (result.status === 'conflict') {
        setRemote(
          result.payload ? { revision: result.revision, payload: result.payload, updatedAt: '' } : null,
        );
        setResolved(false);
        setMessage('Another device has newer data. Choose which copy to keep before syncing again.');
        return;
      }
      if (!result.payload || (await snapshotHash(result.payload)) !== sourceHash) {
        setRemote(
          result.payload ? { revision: result.revision, payload: result.payload, updatedAt: '' } : null,
        );
        setResolved(false);
        setMessage('The account has a different version. Choose which copy to keep before syncing again.');
        return;
      }
      const { error: verificationError } = await requireCloud().rpc('verify_my_snapshot_import', {
        p_request_id: request.id,
        p_readback_hash: sourceHash,
      });
      if (verificationError) throw verificationError;
      localStorage.removeItem('foresite-sync-request');
      if (userId) localStorage.setItem(baselineKey(userId), sourceHash);
      setRemote({ revision: result.revision, payload: result.payload, updatedAt: new Date().toISOString() });
      setRevision(result.revision);
      setLocalHasData(hasLocalData(payload));
      setResolved(true);
      setMessage('Synced and checked. Your on-device data is still here.');
    } catch (reason) {
      setFailure(reason);
    } finally {
      syncRunning.current = false;
      setBusy(false);
    }
  };

  const pullCloud = async () => {
    if (!remote) return;
    setBusy(true);
    setError('');
    try {
      if (!backupDownloaded) throw new Error('Download a local backup before replacing this device copy.');
      const latest = await getCloudSnapshot();
      if (!latest || latest.revision !== remote.revision) {
        setRemote(latest);
        setRevision(latest?.revision ?? 0);
        setResolved(false);
        setMessage('The account copy changed. Review it again and download a fresh backup before choosing.');
        return;
      }
      suppressChange.current = true;
      await replaceLocal(latest.payload);
      onLocalChange();
      if (userId) localStorage.setItem(baselineKey(userId), await snapshotHash(latest.payload));
      setRemote(latest);
      setRevision(latest.revision);
      setLocalHasData(hasLocalData(latest.payload));
      setResolved(true);
      setMessage('Account data loaded. A backup of the previous device data was downloaded.');
    } catch (reason) {
      setFailure(reason);
    } finally {
      setBusy(false);
    }
  };

  const downloadLocalBackup = async () => {
    try {
      downloadSnapshot(await readLocal(), 'local-backup');
      setBackupDownloaded(true);
      setMessage('Local backup downloaded. Keep it somewhere safe before choosing a copy.');
      setError('');
    } catch (reason) {
      setFailure(reason);
    }
  };

  const downloadAccountBackup = () => {
    if (!remote) return;
    downloadSnapshot(remote.payload, 'account-backup');
    setAccountBackupDownloaded(true);
    setMessage('Account backup downloaded. You can now choose to replace the account copy.');
  };

  const syncChangedData = async () => {
    if (suppressChange.current) {
      suppressChange.current = false;
      return;
    }
    if (!userEmail || !resolved || syncRunning.current) return;
    const local = await readLocal();
    if ((await snapshotHash(local)) === (remote ? await snapshotHash(remote.payload) : '')) return;
    await pushLocal();
  };

  useEffect(() => {
    const onChanged = () => {
      window.setTimeout(() => void syncChangedData(), 900);
    };
    window.addEventListener('local-data-changed', onChanged);
    return () => window.removeEventListener('local-data-changed', onChanged);
    // Local writes signal their changes; remote/revision refs are intentionally read at event time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userEmail, resolved, remote?.revision]);

  useEffect(() => {
    if (!userId || !resolved) return;
    let checking = false;
    const checkForRemoteChanges = async () => {
      if (checking || syncRunning.current || document.visibilityState !== 'visible') return;
      checking = true;
      try {
        const latest = await getCloudSnapshot();
        if ((latest?.revision ?? 0) !== (remote?.revision ?? 0)) await inspectAccount();
      } catch (reason) {
        setFailure(reason);
      } finally {
        checking = false;
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkForRemoteChanges();
    };
    const timer = window.setInterval(() => void checkForRemoteChanges(), 20_000);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // Poll only while the account is resolved; inspectAccount handles conflict decisions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, resolved, remote?.revision]);

  const signOut = async () => {
    setBusy(true);
    try {
      const { error: authError } = await requireCloud().auth.signOut();
      if (authError) throw authError;
      setMessage('Signed out. This device still has its local data.');
    } catch (reason) {
      setFailure(reason);
    } finally {
      setBusy(false);
    }
  };

  const deleteAccount = async () => {
    if (!userEmail || deleteEmail.trim().toLowerCase() !== userEmail.toLowerCase()) return;
    if (
      !window.confirm(
        'Permanently delete this account and its cloud data? This device’s local app data will also be cleared. Other devices may still hold offline copies.',
      )
    )
      return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { data, error: functionError } = await requireCloud().functions.invoke('delete-account', {
        body: { confirmEmail: deleteEmail.trim() },
      });
      if (functionError || !data?.deleted)
        throw functionError ?? new Error('Account deletion did not complete.');
      await db.transaction('rw', db.activities, db.records, db.entries, db.settings, async () => {
        await db.activities.clear();
        await db.records.clear();
        await db.entries.clear();
        await db.settings.clear();
      });
      localStorage.removeItem('foresite-sync-source');
      localStorage.removeItem('foresite-sync-request');
      await requireCloud().auth.signOut();
      setUserEmail('');
      setRemote(null);
      setRevision(null);
      setResolved(false);
      setLocalHasData(false);
      setDeleteEmail('');
      onLocalChange();
      setMessage(
        'Account and cloud data deleted. This device’s local data was cleared too. Clear browser data on other devices to remove their offline copies.',
      );
    } catch (reason) {
      setFailure(reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="card setting-section cloud-account"
      hidden={!visible}
      aria-labelledby="account-heading"
    >
      <div className="section-head">
        <div>
          <div className="eyebrow">ACCOUNT & SYNC</div>
          <h2 id="account-heading">Your account</h2>
        </div>
      </div>
      {!cloudConfigured ? (
        <p>
          Cloud accounts are not configured yet. Add the Supabase project URL and publishable key to the
          deploy environment.
        </p>
      ) : userEmail && mode !== 'newPassword' ? (
        <>
          <p>
            Signed in as <strong>{userEmail}</strong>.
          </p>
          <p className="muted">
            Local changes sync in the background after the first copy is confirmed. Your local database and
            backups stay available.
          </p>
          {revision !== null && <p className="muted">Account data version: {revision}</p>}
          {!resolved && (
            <div className="backup-actions">
              {!remote && localHasData && (
                <button className="button" disabled={busy} onClick={() => void pushLocal()}>
                  Copy this device to my account
                </button>
              )}
              {remote && localHasData && (
                <>
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => void downloadLocalBackup()}
                  >
                    {backupDownloaded ? 'Download local backup again' : 'Download local backup'}
                  </button>
                  <button className="button secondary" disabled={busy} onClick={downloadAccountBackup}>
                    {accountBackupDownloaded ? 'Download account backup again' : 'Download account backup'}
                  </button>
                  <button
                    className="button secondary"
                    disabled={busy || !backupDownloaded}
                    onClick={() => void pullCloud()}
                  >
                    {backupDownloaded ? 'Keep account copy on this device' : 'Download a local backup first'}
                  </button>
                  <button
                    className="button"
                    disabled={busy || !accountBackupDownloaded}
                    onClick={() => void pushLocal(true)}
                  >
                    Keep this device and replace account copy
                  </button>
                </>
              )}
              {remote && !localHasData && (
                <button className="button secondary" disabled={busy} onClick={() => void pullCloud()}>
                  Download account data to this device
                </button>
              )}
              {!remote && !localHasData && (
                <button className="button secondary" disabled={busy} onClick={() => void inspectAccount()}>
                  Check account data
                </button>
              )}
            </div>
          )}
          {resolved && (
            <div className="backup-actions">
              <button className="button" disabled={busy} onClick={() => void pushLocal()}>
                Sync now
              </button>
              <button className="button secondary" disabled={busy} onClick={() => void inspectAccount()}>
                Refresh account copy
              </button>
              {remote && (
                <button
                  className="text-button"
                  onClick={() => downloadSnapshot(remote.payload, 'account-backup')}
                >
                  Download account backup
                </button>
              )}
            </div>
          )}
          <button className="text-button" disabled={busy} onClick={() => void signOut()}>
            Sign out
          </button>
          <details className="account-delete">
            <summary>Delete account</summary>
            <p>
              This permanently deletes your account and cloud data. This device’s local data will also be
              cleared. Other devices can keep offline copies until their browser data is cleared.
            </p>
            <label>
              Type your account email to confirm
              <input
                type="email"
                value={deleteEmail}
                onChange={(event) => setDeleteEmail(event.target.value)}
              />
            </label>
            <button
              className="button danger"
              disabled={busy || deleteEmail.trim().toLowerCase() !== userEmail.toLowerCase()}
              onClick={() => void deleteAccount()}
            >
              Permanently delete account
            </button>
          </details>
        </>
      ) : (
        <>
          {mode === 'newPassword' ? (
            <p>Choose a new password to finish the reset.</p>
          ) : (
            <p>Sign in to keep a private copy of your routines and records across devices.</p>
          )}
          <form className="account-form" onSubmit={authSubmit}>
            {mode !== 'newPassword' && (
              <label>
                Email
                <input
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
              </label>
            )}
            {mode !== 'reset' && (
              <label>
                {mode === 'newPassword' ? 'New password' : 'Password'}
                <input
                  type="password"
                  autoComplete={
                    mode === 'newPassword'
                      ? 'new-password'
                      : mode === 'signIn'
                        ? 'current-password'
                        : 'new-password'
                  }
                  minLength={8}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
              </label>
            )}
            <div className="backup-actions">
              <button className="button" disabled={busy} type="submit">
                {mode === 'signUp'
                  ? 'Create account'
                  : mode === 'reset'
                    ? 'Send reset link'
                    : mode === 'newPassword'
                      ? 'Save password'
                      : 'Sign in'}
              </button>
            </div>
          </form>
          <div className="account-links">
            {mode !== 'signIn' && mode !== 'newPassword' && (
              <button className="text-button" onClick={() => setMode('signIn')}>
                I already have an account
              </button>
            )}
            {mode === 'signIn' && (
              <>
                <button className="text-button" onClick={() => setMode('signUp')}>
                  Create an account
                </button>
                <button className="text-button" onClick={() => setMode('reset')}>
                  Forgot password?
                </button>
              </>
            )}
          </div>
        </>
      )}
      {busy && <p role="status">Working…</p>}
      {error && (
        <p className="account-error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="account-message" role="status">
          {message}
        </p>
      )}
      {(backupDownloaded || accountBackupDownloaded) && (
        <p className="muted">Keep downloaded backups somewhere safe.</p>
      )}
    </section>
  );
}
