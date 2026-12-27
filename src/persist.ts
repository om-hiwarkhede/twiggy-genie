/**
 * Supabase-backed snapshot persistence for the in-memory Store.
 *
 * Every few seconds (and once on graceful shutdown) the full store state —
 * users, carts, confirmations, orders, audit tail — is upserted as one JSONB
 * row in `public.app_state`. On boot the snapshot is restored, so process
 * crashes, service restarts and instance reboots recover carts/orders instead
 * of losing them. Eval tokens are intentionally NOT persisted (they are
 * cheap to re-mint; organizers and guest sessions mint fresh ones per run).
 *
 * Access control: the table uses the publishable key with an RLS policy that
 * requires the `x-state-key` header to equal SUPABASE_STATE_SECRET. That
 * secret lives only in the server's .env (never shipped to the browser), so
 * the public anon key alone cannot read or write snapshots.
 *
 * Fail-open: without SUPABASE_STATE_SECRET (or on any network error) the
 * server runs purely in-memory, exactly as before.
 */
import type { Store } from "./store.js";

const SNAPSHOT_ID = "main";
const DEFAULT_INTERVAL_MS = 5000;

export function persistenceConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY && process.env.SUPABASE_STATE_SECRET);
}

function restHeaders(): Record<string, string> {
  return {
    apikey: process.env.SUPABASE_ANON_KEY ?? "",
    Authorization: `Bearer ${process.env.SUPABASE_ANON_KEY ?? ""}`,
    "x-state-key": process.env.SUPABASE_STATE_SECRET ?? "",
    "Content-Type": "application/json",
  };
}

function restUrl(path: string): string {
  return `${process.env.SUPABASE_URL}/rest/v1/${path}`;
}

/** Restore the latest snapshot into the store. Returns true if state was loaded. */
export async function loadSnapshot(store: Store): Promise<boolean> {
  if (!persistenceConfigured()) return false;
  try {
    const res = await fetch(restUrl(`app_state?id=eq.${SNAPSHOT_ID}&select=state,updated_at`), {
      headers: restHeaders(),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`[persist] load failed: HTTP ${res.status}`);
      return false;
    }
    const rows = (await res.json()) as Array<{ state?: unknown; updated_at?: string }>;
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (row?.state) {
      store.loadState(row.state);
      console.error(`[persist] restored snapshot saved at ${row.updated_at ?? "unknown"}`);
      return true;
    }
    console.error("[persist] no existing snapshot found; starting fresh");
    return false;
  } catch (err) {
    console.error("[persist] load error (starting fresh):", err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** Upsert the current store state as the single snapshot row. */
export async function saveSnapshot(store: Store): Promise<void> {
  if (!persistenceConfigured()) return;
  const res = await fetch(restUrl(`app_state?on_conflict=id`), {
    method: "POST",
    headers: { ...restHeaders(), Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      id: SNAPSHOT_ID,
      state: store.serializeState(),
      updated_at: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${body.slice(0, 160)}`);
  }
}

/** Snapshot every `intervalMs`; returns a stop function. Errors are logged once per distinct message. */
export function startPersister(store: Store, intervalMs = DEFAULT_INTERVAL_MS): () => void {
  if (!persistenceConfigured()) return () => {};
  let lastError = "";
  const timer = setInterval(() => {
    saveSnapshot(store).then(
      () => {
        lastError = "";
      },
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== lastError) {
          lastError = msg;
          console.error("[persist] save failed:", msg);
        }
      },
    );
  }, intervalMs);
  timer.unref?.();
  console.error(`[persist] snapshot persister active (every ${intervalMs}ms)`);
  return () => clearInterval(timer);
}
