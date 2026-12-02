import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import type { Activity, Entry, RecordItem, Setting } from './db';

export type LocalSnapshot = {
  activities: Activity[];
  records: RecordItem[];
  entries: Entry[];
  settings: Setting[];
};

export type CloudSnapshot = { revision: number; payload: LocalSnapshot; updatedAt: string };

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

export const cloudConfigured = Boolean(supabaseUrl && supabaseKey);
export const supabase: SupabaseClient | null = cloudConfigured
  ? createClient(supabaseUrl!, supabaseKey!, {
      auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true },
    })
  : null;

export function requireCloud() {
  if (!supabase) throw new Error('Cloud sync is not configured for this app.');
  return supabase;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export async function snapshotHash(snapshot: LocalSnapshot): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(snapshot));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function getCloudSnapshot(): Promise<CloudSnapshot | null> {
  const { data, error } = await requireCloud().rpc('get_my_snapshot');
  if (error) throw error;
  if (!data || data.revision === 0) return null;
  return data as CloudSnapshot;
}

export async function saveCloudSnapshot(
  payload: LocalSnapshot,
  baseRevision: number,
  requestId: string,
  sourceKey: string,
) {
  const sourceHash = await snapshotHash(payload);
  const { data, error } = await requireCloud().rpc('save_my_snapshot', {
    p_base_revision: baseRevision,
    p_payload: payload,
    p_request_id: requestId,
    p_source_key: sourceKey,
    p_source_hash: sourceHash,
  });
  if (error) throw error;
  return { result: data as { status: 'saved' | 'conflict'; revision: number; payload: LocalSnapshot | null }, sourceHash };
}

export function getSession(): Promise<{ data: { session: Session | null }; error: Error | null }> {
  return requireCloud().auth.getSession();
}
