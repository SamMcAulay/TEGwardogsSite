// Keeps each game server's queue tiers (game 0.3.3+) equal to the linked members' tiers: staff 1,
// Premium 2, Verified 3, every 10 minutes. Warcon has no queue-tier feature, so this goes through
// its "raw" action to the game's /v1/queue-tiers routes. The site owns each server's whole tier
// list: anyone on it who is not a linked member with a tier is taken off. Reserved slots still come
// before every tier. Tested on EU on 2026-12-10: add, read back and remove all as written here.
// Needs WARCON_QUEUE_TOKEN, an org API key with only "Raw RCON".

import type { Store } from '../accounts/store';
import { jobRan } from '../jobs';

export interface TierEntry {
  steamId: string;
  tier: number;
}

export interface QueueSyncResult {
  servers: number;
  added: number;
  removed: number;
  failed: number;
}

/** POST {base}/api/servers/:id/rcon/raw, which answers the game's status and body. */
export function rawCaller(baseUrl: string, token: string, doFetch: typeof fetch = fetch) {
  return async (serverId: string, method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await doFetch(`${baseUrl}/api/servers/${encodeURIComponent(serverId)}/rcon/raw`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ method, path, ...(body === undefined ? {} : { body }) }),
      signal: AbortSignal.timeout(30_000),
      cache: 'no-store',
    });
    const said = (await res.json().catch(() => null)) as { message?: unknown; result?: { status?: number; body?: unknown } } | null;
    if (!res.ok) throw new Error(`raw ${method} ${path}: Warcon answered HTTP ${res.status}${typeof said?.message === 'string' ? `: ${said.message.slice(0, 200)}` : ''}`);
    const status = said?.result?.status ?? 0;
    const game = said?.result?.body;
    if (status < 200 || status >= 300) throw new Error(`${method} ${path}: game answered ${status}${game ? `: ${JSON.stringify(game).slice(0, 200)}` : ''}`);
    return game;
  };
}

/**
 * The tier list in a GET /v1/queue-tiers answer. Throws on a shape it does not know, so a changed
 * answer never reads as an empty list (which would re-add everyone, or worse, remove nobody wrongly).
 */
export function parseTiers(body: unknown): TierEntry[] {
  const b = body as Record<string, unknown> | unknown[] | null;
  const list = Array.isArray(b) ? b : (b?.players ?? b?.entries ?? b?.tiers ?? b?.queueTiers);
  if (!Array.isArray(list)) throw new Error(`queue-tiers: unknown answer ${JSON.stringify(body).slice(0, 200)}`);
  return list.map((e) => {
    const r = e as Record<string, unknown>;
    const steamId = String(r.steamId ?? r.SteamId ?? r.playerId ?? '');
    const tier = Number(r.tier ?? r.Tier);
    if (!/^\d{17}$/.test(steamId) || !Number.isInteger(tier)) throw new Error(`queue-tiers: unknown entry ${JSON.stringify(e).slice(0, 200)}`);
    return { steamId, tier };
  });
}

// shortcut: 500 ids a request (~12 KB) keeps far under the game's 64 KB, fine up to thousands of links.
const CHUNK = 500;
const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

type Raw = ReturnType<typeof rawCaller>;

/** The server's whole tier list: the game answers at most 100 a read, with the list's `total`. */
export async function readTiers(raw: Raw, serverId: string): Promise<TierEntry[]> {
  const all: TierEntry[] = [];
  for (;;) {
    const body = await raw(serverId, 'GET', `/v1/queue-tiers?limit=100&offset=${all.length}`);
    const page = parseTiers(body);
    all.push(...page);
    const total = Number((body as { total?: unknown }).total);
    if (page.length === 0 || !(all.length < total)) return all;
  }
}

/** One server: take off who is gone or changed tier, then add who is missing, a tier at a time. */
export async function syncServerTiers(raw: Raw, serverId: string, want: TierEntry[]): Promise<Omit<QueueSyncResult, 'servers'>> {
  const have = new Map((await readTiers(raw, serverId)).map((e) => [e.steamId, e.tier]));
  const wantMap = new Map(want.map((e) => [e.steamId, e.tier]));
  const remove = [...have].filter(([id, t]) => wantMap.get(id) !== t).map(([id]) => id);
  const add = want.filter((e) => have.get(e.steamId) !== e.tier);
  const r = { added: 0, removed: 0, failed: 0 };
  for (const ids of chunks(remove)) {
    try {
      await raw(serverId, 'POST', '/v1/queue-tiers/remove', { playerIds: ids });
      r.removed += ids.length;
    } catch (e) {
      r.failed += ids.length;
      console.error('[queue] remove failed:', e instanceof Error ? e.message : e);
    }
  }
  for (const tier of [...new Set(add.map((e) => e.tier))].sort()) {
    for (const ids of chunks(add.filter((e) => e.tier === tier).map((e) => e.steamId))) {
      try {
        await raw(serverId, 'POST', '/v1/queue-tiers', { tier, playerIds: ids });
        r.added += ids.length;
      } catch (e) {
        r.failed += ids.length;
        console.error('[queue] add failed:', e instanceof Error ? e.message : e);
      }
    }
  }
  return r;
}

/** Every server in turn; one failing server does not stop the others. */
export async function syncQueueTiers(raw: Raw, serverIds: string[], want: TierEntry[]): Promise<QueueSyncResult> {
  const total: QueueSyncResult = { servers: 0, added: 0, removed: 0, failed: 0 };
  for (const id of serverIds) {
    try {
      const r = await syncServerTiers(raw, id, want);
      total.servers++;
      total.added += r.added;
      total.removed += r.removed;
      total.failed += r.failed;
    } catch (e) {
      total.failed++;
      console.error(`[queue] server ${id} failed:`, e instanceof Error ? e.message : e);
    }
  }
  return total;
}

/** Linked members with a tier; the site's tiers 1–3 are the game's. */
export const wantedTiers = (store: Store): TierEntry[] => store.tiered().map((p) => ({ steamId: p.steamId, tier: p.tier }));

const g = globalThis as unknown as { __queueSync?: ReturnType<typeof setInterval>; __queueSyncRunning?: boolean };

/** Reads a server's live tier list, for the staff page; null when no key is set. */
export function queueReader(baseUrl: string): ((serverId: string) => Promise<TierEntry[]>) | null {
  const token = (process.env.WARCON_QUEUE_TOKEN ?? '').trim();
  if (!token) return null;
  const raw = rawCaller(baseUrl, token);
  return (serverId) => readTiers(raw, serverId);
}

export function startQueueTierSync(opts: { store: Store; baseUrl: string; serverIds: () => Promise<string[]>; intervalMs?: number }): void {
  const token = (process.env.WARCON_QUEUE_TOKEN ?? '').trim();
  if (g.__queueSync || !token) return;
  const raw = rawCaller(opts.baseUrl, token);
  const run = async () => {
    const want = wantedTiers(opts.store);
    // An empty list would wipe every server's tiers, which is never what anyone means.
    if (g.__queueSyncRunning || want.length === 0) return;
    g.__queueSyncRunning = true;
    try {
      const res = await syncQueueTiers(raw, await opts.serverIds(), want);
      if (res.added || res.removed || res.failed) console.log(`[queue] sync: ${res.servers} servers, +${res.added} −${res.removed}, ${res.failed} failed`);
      jobRan('queueTiers', { error: res.failed ? `${res.failed} failed` : null, note: `${want.length} wanted on ${res.servers} servers: +${res.added} −${res.removed}` });
    } catch (e) {
      console.error('[queue] sync failed:', e instanceof Error ? e.message : e);
      jobRan('queueTiers', { error: e instanceof Error ? e.message : String(e) });
    } finally {
      g.__queueSyncRunning = false;
    }
  };
  void run();
  g.__queueSync = setInterval(run, opts.intervalMs ?? 10 * 60_000);
  g.__queueSync.unref?.();
}
