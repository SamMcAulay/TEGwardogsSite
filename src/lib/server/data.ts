// Page-facing reads: Warcon's answers turned into the view types in views.ts. Every function
// is async and says whether its data is stale and which servers failed (Loaded<T>).
import { serverSlug } from '@/lib/url';
import { KOTH_CAP, mapWins, type MapWins } from '@/lib/game';
import { playedSeconds } from './rounds';
import { siteEnv } from './warcon/env';
import { searchIndex, warcon } from './warcon';
import { fanOut, mergeNewest } from './warcon/merge';
import { TTL, type KillKind, type WarconApi } from './warcon/api';
import type { WAnalytics, WBoardRow, WKill, WLive, WMatchSummary } from './warcon/schemas';
import { orgBannedIds } from './bans';
import { factionTag, NewPlayers, seasonOneMain, type LiveTag } from './live-tags';
import { SEASON_THREE_START, snapshot, snapshotBoard, snapshotOf, isFrozen, seasonView, withRetired, type Season, type SeasonView } from './seasons';
import type {
  KillRow, LeaderRow, LivePlayer, Loaded, MatchAward, MatchPlayerRow, MatchRow, Metric, NetworkSummary, Period,
  PlayerProfile, PlayerSearchRow, PopulationPoint, Records, RecordRow, RecordShot, ServerRow, FriendStatus,
} from './views';
import { RECORD_CAUSES } from '@/lib/weapon-classes';
import { clanTag } from '@/lib/clans';
import { accounts, presenceHidden } from './accounts';
import { MAX_FRIENDS } from './accounts/store';
import { HIDDEN_NAME, maskAward, maskKill, maskLine, maskLive, RECENT_S, recentRound } from './presence';
import { momentum } from '@/lib/momentum';
import type { ReplayData } from '@/lib/replay';
import { groupClans, type Clan, type ClanSort } from './clans';

const sec = (iso: string | null | undefined): number | null => (iso ? Math.floor(Date.parse(iso) / 1000) : null);
const loaded = <T>(data: T, stale = false, missing: string[] = []): Loaded<T> => ({ data, stale, missing });

/** Warcon's "NA-WEST" reads as "NA-West"; "EU#1" is left alone. */
const tidyShort = (short: string) =>
  short.replace(/^([A-Za-z]+)-([A-Za-z]+)$/, (_, region: string, word: string) =>
    `${region.toUpperCase()}-${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`);
export const shortNameOf = (name: string) => tidyShort(name.split(' - ')[0].trim());
/** A full Warcon name with its short part tidied: "NA-WEST - TEG.gg" -> "NA-West - TEG.gg". */
export function serverNameOf(name: string): string {
  const [head, ...rest] = name.split(' - ');
  return [tidyShort(head.trim()), ...rest].join(' - ');
}
/** "EU#1" and "NA-West" both start with their region. */
export function regionOf(shortName: string): string {
  const r = shortName.split(/[#-]/)[0].trim().toUpperCase();
  return r === 'OC' ? 'OCE' : r;
}

/** The servers to show: SERVER_IDS order when set, else Warcon's. */
async function serverList() {
  const { value, stale } = await warcon().servers();
  const ids = siteEnv().serverIds;
  const picked = ids.length
    ? ids.map((id) => value.find((s) => s.id === id)).filter((s) => s !== undefined)
    : [...value].sort((a, b) => a.sortOrder - b.sortOrder);
  return { list: picked.map((s) => ({ ...s, name: serverNameOf(s.name) })), stale };
}

/** Server ids a caller may read: all visible ones for null, the one asked for if visible, else none. */
async function visibleIds(serverId: string | null | undefined): Promise<string[]> {
  const ids = (await serverList()).list.map((s) => s.id);
  if (!serverId) return ids;
  return ids.includes(serverId) ? [serverId] : [];
}

/** The ids of the servers the site shows, in order. */
export async function visibleServerIds(): Promise<string[]> {
  return visibleIds(null);
}

/** The servers the site shows, id and display name, in order. */
export async function visibleServers(): Promise<{ id: string; name: string }[]> {
  return (await serverList()).list.map((s) => ({ id: s.id, name: s.name }));
}

/** The org's all-time board (up to 10,000 players, every one with any time on), for history.db's daily snapshot. */
export async function historyBoard() {
  const { list } = await serverList();
  if (!list[0]) return [];
  const ex = await warcon().boardExport(list[0].id, { scope: 'org', range: 'all', sort: 'playtime', minMinutes: 0 });
  return ex.value.map((r) => ({
    steamId: r.steamId,
    totals: { kills: r.kills, deaths: r.deaths, minutes: r.minutes, matches: r.matches, wins: r.wins, losses: r.losses, draws: r.draws, headshots: r.headshots, cash: r.cash },
  }));
}

/** live: Warcon's answer (null = it has never observed the server); unknown = the call failed. */
function serverRow(s: { id: string; name: string }, live: WLive | null, unknown = false, hidden: ReadonlySet<string> = NO_ONE): ServerRow {
  const st = live?.status ?? null;
  const shortName = shortNameOf(s.name);
  return {
    id: s.id,
    slug: serverSlug(s.name),
    name: s.name,
    shortName,
    region: regionOf(shortName),
    online: unknown ? null : !!live?.ok && !!st,
    updatedAt: sec(live?.observedAt),
    status: st && {
      serverName: st.serverName,
      map: st.map,
      experiences: st.experiences,
      lighting: st.lighting || null,
      matchSeconds: st.matchSeconds ?? undefined,
      players: { current: st.playerCount, max: st.maxPlayers },
      scoreCap: st.scoreCap ?? KOTH_CAP,
      scoreTick: st.scoreTick ?? null,
      factionScores: st.scores,
      rotation: { now: st.rotationNow ?? null, next: st.rotationNext ?? null },
    },
    players: (live?.players ?? []).map((p) => maskLive({ name: p.name, steamId: p.steamId, faction: p.faction ?? '', kills: p.kills, deaths: p.deaths, cash: p.cash }, hidden)),
    playerCount: st?.playerCount ?? 0,
    joinCode: live?.gameServerId || null,
    startedAt: sec(live?.startedAt),
  };
}

const NO_ONE: ReadonlySet<string> = new Set();

/**
 * Every server's live status. Members who hide where they play show as "Hidden player" on the
 * scoreboards; `unmasked` is for /friends only, which shows accepted friends where they are.
 */
export async function getServers(opts: { unmasked?: boolean } = {}): Promise<Loaded<ServerRow[]>> {
  const { list, stale } = await serverList();
  const r = await fanOut(list.map((s) => s.id), (id) => warcon().live(id));
  const hidden = opts.unmasked ? NO_ONE : presenceHidden();
  const rows = list.map((s) => serverRow(s, r.ok.find((o) => o.id === s.id)?.value ?? null, r.failed.includes(s.id), hidden));
  return loaded(rows, stale || r.stale, r.failed);
}

/** By page address ("eu1") or Warcon id; the id still works so older links keep resolving. */
export async function getServer(slugOrId: string): Promise<Loaded<ServerRow> | null> {
  const { list } = await serverList();
  const s = list.find((x) => serverSlug(x.name) === slugOrId) ?? list.find((x) => x.id === slugOrId);
  if (!s) return null;
  const id = s.id;
  try {
    const live = await warcon().live(id);
    return loaded(serverRow(s, live.value, false, presenceHidden()), live.stale);
  } catch {
    return loaded(serverRow(s, null, true), false, [id]);
  }
}

const g = globalThis as unknown as { __newPlayers?: NewPlayers };
function newPlayers(): NewPlayers {
  return (g.__newPlayers ??= new NewPlayers({
    summary: async (steamId) => warcon().playerSummary((await serverList()).list[0].id, steamId),
    knownMinutes: (steamId) => searchIndex(async () => (await serverList()).list[0].id).minutes(steamId),
  }));
}

/** Each live player's scoreboard tags (see live-tags.ts); players with none are left out. */
export async function liveTags(players: LivePlayer[]): Promise<Record<string, LiveTag[]>> {
  const fresh = await newPlayers().check(players.map((p) => p.steamId));
  const out: Record<string, LiveTag[]> = {};
  for (const p of players) {
    const tags = [fresh.has(p.steamId) && ('new' as const), factionTag(p.faction, seasonOneMain(p.steamId))].filter((t) => !!t);
    if (tags.length) out[p.steamId] = tags;
  }
  return out;
}

/** Servers whose live status is unknown count toward serversTotal only, and are listed in missing. */
export async function networkSummary(servers: ServerRow[]): Promise<Loaded<NetworkSummary>> {
  const r = await fanOut(servers.map((s) => s.id), (id) => warcon().analytics(id, '24h'));
  const sum = (f: (a: (typeof r.ok)[number]['value']) => number) => r.ok.reduce((n, o) => n + f(o.value), 0);
  const known = servers.filter((s) => s.online !== null);
  const unknown = servers.filter((s) => s.online === null).map((s) => s.id);
  return loaded(
    {
      playersOnline: known.reduce((n, s) => n + s.playerCount, 0),
      capacity: known.reduce((n, s) => n + (s.status?.players.max ?? 0), 0),
      serversOnline: known.filter((s) => s.online).length,
      serversTotal: servers.length,
      killsToday: sum((a) => a.combat?.kills ?? 0),
      playersToday: sum((a) => a.summary.uniquePlayers),
      matchesToday: sum((a) => a.summary.matches),
      peakToday: Math.max(0, ...r.ok.map((o) => o.value.summary.peakPlayers)),
    },
    r.stale,
    [...new Set([...unknown, ...r.failed])],
  );
}

export async function population(serverId: string | null, range: '24h' | '7d'): Promise<Loaded<PopulationPoint[]>> {
  const ids = await visibleIds(serverId);
  const r = await fanOut(ids, (id) => warcon().analytics(id, range));
  const byTs = new Map<number, PopulationPoint>();
  for (const { value } of r.ok) {
    for (const p of value.population) {
      const ts = sec(p.ts)!;
      const cur = byTs.get(ts) ?? { ts, players: 0, max: 0 };
      cur.players += p.avg ?? 0;
      cur.max += p.cap ?? 0;
      byTs.set(ts, cur);
    }
  }
  return loaded([...byTs.values()].sort((a, b) => a.ts - b.ts), r.stale, r.failed);
}

interface PopulationSeries { bucketSeconds: number; points: PopulationPoint[] }

/**
 * One server's average players: over 30 days in Warcon's 2 h buckets (the weekly pattern), and over
 * the last 7 days in its 30 min buckets (a single day in detail).
 */
export async function populationHistory(serverId: string): Promise<Loaded<{ month: PopulationSeries; week: PopulationSeries }>> {
  const none = { bucketSeconds: 0, points: [] };
  if (!(await visibleIds(serverId)).length) return loaded({ month: none, week: none });
  const series = (a: WAnalytics): PopulationSeries => ({
    bucketSeconds: a.bucketSeconds,
    points: a.population.filter((p) => p.avg != null).map((p) => ({ ts: sec(p.ts)!, players: p.avg!, max: p.cap ?? 0 })),
  });
  const [month, week] = await Promise.all([warcon().analytics(serverId, '30d'), warcon().analytics(serverId, '7d')]);
  return loaded({ month: series(month.value), week: series(week.value) }, month.stale || week.stale);
}

export function metricValue(metric: Metric, r: { kills: number; deaths: number; minutes: number; matches: number; wins: number; losses: number; draws: number; cash: number }) {
  switch (metric) {
    case 'kills': return r.kills;
    case 'deaths': return r.deaths;
    case 'kd': return r.kills / Math.max(1, r.deaths);
    case 'perHour': return r.minutes > 0 ? r.kills / (r.minutes / 60) : 0;
    case 'playtime': return r.minutes * 60;
    case 'matches': return r.matches;
    case 'wins': return r.wins;
    case 'winRate': {
      const decided = r.wins + r.losses + r.draws;
      return decided ? r.wins / decided : 0;
    }
    case 'cash': return r.cash;
  }
}

/** Warcon board pages scanned past the one asked for, to fill it after removing banned players. */
const BOARD_SCAN_EXTRA = 10;
/** Deepest board page served (the top 1,000), as Warcon's own public boards; each deeper page costs Warcon one more query. */
export const MAX_BOARD_PAGE = 20;
/** Warcon board pages fetched at once for one request. */
const BOARD_FETCH_CONCURRENCY = 4;

/** fn over items, at most `limit` at a time, results in order. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * A leaderboard page without org-banned players. Warcon serves 50 rows a page with its own ranks;
 * banned rows are dropped, the page is filled from the following Warcon pages, and ranks are
 * renumbered so the board reads 1, 2, 3 with no gaps. Throws if the ban list has never loaded, so
 * the page shows "unavailable" rather than banned players.
 */
/** Rows a board page shows; the same as Warcon's own page size. */
const BOARD_PAGE_SIZE = 50;

type BoardQuery = { scope: 'server' | 'org'; range: Exclude<Period, 's2' | 's3'>; sort: Metric };
interface Kept {
  kept: WBoardRow[];
  total: number;
  pageSize: number;
  stale: boolean;
}

/** The whole board from one export, banned players removed: every page and the total are exact. */
async function keptFromExport(anchor: string, query: BoardQuery, banned: ReadonlySet<string>): Promise<Kept> {
  const ex = await warcon().boardExport(anchor, query);
  const kept = ex.value.filter((r) => !banned.has(r.steamId));
  return { kept, total: kept.length, pageSize: BOARD_PAGE_SIZE, stale: ex.stale };
}

/** The fallback when the export fails (e.g. its 10-a-minute limit): Warcon pages up to `page`, topped up. */
async function keptFromPages(anchor: string, query: BoardQuery, banned: ReadonlySet<string>, page: number): Promise<Kept> {
  const board = (p: number) => warcon().board(anchor, { ...query, page: p });
  const first = await board(1);
  const pageSize = first.value.pageSize;
  const want = page * pageSize;
  const lastWarconPage = Math.min(Math.max(1, Math.ceil(first.value.total / pageSize)), MAX_BOARD_PAGE + BOARD_SCAN_EXTRA);
  const kept: WBoardRow[] = [];
  let bannedSeen = 0;
  let stale = first.stale;
  const take = (cur: Awaited<ReturnType<typeof board>>) => {
    stale ||= cur.stale;
    for (const r of cur.value.rows) {
      if (banned.has(r.steamId)) bannedSeen++;
      else kept.push(r);
    }
  };
  take(first);
  const upTo = Math.min(page, lastWarconPage);
  const needed = await mapLimited(Array.from({ length: upTo - 1 }, (_, i) => i + 2), BOARD_FETCH_CONCURRENCY, board);
  for (const cur of needed) take(cur);
  let scanned = upTo;
  // Banned players removed leave the page short: top up from the following pages.
  for (let p = upTo + 1; p <= lastWarconPage && p <= page + BOARD_SCAN_EXTRA && kept.length < want; p++) {
    take(await board(p));
    scanned = p;
  }
  // Exact once every Warcon page was read; otherwise Warcon's total less the banned rows met so far.
  const total = scanned >= lastWarconPage ? kept.length : Math.max(kept.length, first.value.total - bannedSeen);
  return { kept, total, pageSize, stale };
}

/** A season board's playtime floor, as Warcon's boards. */
const SEASON_FLOOR_MINUTES = 60;

/**
 * A season's whole board. Warcon has no "since" range, so on each of today's servers season three
 * is its all-time board less everything before (the 'before' snapshot), and season two is that
 * server's season-two snapshot; the network board adds the servers up. One playtime-sorted export
 * per server, every player on it, serves every stat and the names. Warcon caps an export at 10,000
 * players, which on a long-running server drops only those with the least time there all time: a
 * few minutes, far below the 60-minute floor.
 */
async function keptSeason(season: 's2' | 's3', serverIds: string[], sort: Metric, banned: ReadonlySet<string>): Promise<Kept> {
  const exports = await Promise.all(
    serverIds.map((id) => warcon().boardExport(id, { scope: 'server', range: 'all', sort: 'playtime', minMinutes: 0 })),
  );
  const sum = new Map<string, WBoardRow>();
  let stale = false;
  serverIds.forEach((id, i) => {
    const snap = snapshotBoard(season === 's3' ? 'before' : 's2', id);
    if (snap === 'unavailable') throw new Error(`${season} snapshot is not installed`);
    stale ||= exports[i].stale;
    for (const r of exports[i].value) {
      const b = snap.get(r.steamId);
      const less = (all: number, s1: number) => Math.max(0, all - s1);
      let two: WBoardRow;
      if (season === 's2') {
        if (!b) continue;
        two = { ...r, minutes: b.seconds / 60, kills: b.kills, deaths: b.deaths, headshots: b.headshots, matches: b.matches,
                wins: b.wins, losses: b.losses, draws: b.draws, cash: b.cash };
      } else {
        two = b
          ? { ...r, minutes: less(r.minutes, b.seconds / 60), kills: less(r.kills, b.kills), deaths: less(r.deaths, b.deaths),
              headshots: less(r.headshots, b.headshots), matches: less(r.matches, b.matches), wins: less(r.wins, b.wins),
              losses: less(r.losses, b.losses), draws: less(r.draws, b.draws), cash: less(r.cash, b.cash) }
          : r;
      }
      const had = sum.get(r.steamId);
      if (!had) {
        sum.set(r.steamId, { ...two, vehicleKills: 0, killStreak: 0 });
        continue;
      }
      const newer = (Date.parse(two.lastSeen ?? '') || 0) > (Date.parse(had.lastSeen ?? '') || 0);
      sum.set(r.steamId, {
        ...had,
        name: newer ? two.name : had.name, lastSeen: newer ? two.lastSeen : had.lastSeen,
        minutes: had.minutes + two.minutes, kills: had.kills + two.kills, deaths: had.deaths + two.deaths,
        headshots: had.headshots + two.headshots, matches: had.matches + two.matches, wins: had.wins + two.wins,
        losses: had.losses + two.losses, draws: had.draws + two.draws, cash: had.cash + two.cash,
      });
    }
  });
  const kept = [...sum.values()]
    .filter((r) => r.minutes >= SEASON_FLOOR_MINUTES && !banned.has(r.steamId))
    .sort((a, b) => metricValue(sort, b) - metricValue(sort, a) || b.kills - a.kills || a.steamId.localeCompare(b.steamId));
  return { kept, total: kept.length, pageSize: BOARD_PAGE_SIZE, stale };
}

/**
 * A leaderboard page without org-banned players, ranked 1, 2, 3 with no gaps. Built from the whole
 * board (one Warcon export, cached), so every page costs the same; falls back to Warcon's pages
 * when the export fails. Throws if the ban list has never loaded, so the page shows "unavailable"
 * rather than banned players. Boards stop at page MAX_BOARD_PAGE.
 */
export async function leaderboard(q: { metric: Metric; period: Period; serverId?: string | null; page?: number; members?: Set<string>; me?: string | null }) {
  const anchor = (await visibleIds(q.serverId))[0];
  if (!anchor) return loaded({ rows: [] as LeaderRow[], total: 0, pageSize: BOARD_PAGE_SIZE, mine: null as { rank: number; page: number | null } | null });
  const banned = await orgBannedIds();
  const page = Math.min(Math.max(1, Math.floor(q.page ?? 1)), MAX_BOARD_PAGE);
  let board: Kept;
  if (q.period === 's2' || q.period === 's3') {
    board = await keptSeason(q.period, await visibleIds(q.serverId), q.metric, banned.ids);
  } else {
    const query: BoardQuery = { scope: q.serverId ? 'server' : 'org', range: q.period, sort: q.metric };
    try {
      board = await keptFromExport(anchor, query, banned.ids);
    } catch (e) {
      // Only the whole board can be filtered to members; a page-by-page board would miss most of them.
      if (q.members) throw e;
      console.error('[board] export failed, reading pages instead:', e instanceof Error ? e.message : e);
      board = await keptFromPages(anchor, query, banned.ids, page);
    }
  }
  if (q.members) {
    const kept = board.kept.filter((r) => q.members!.has(r.steamId));
    board = { ...board, kept, total: kept.length };
  }
  const { kept, pageSize } = board;
  const total = Math.min(board.total, MAX_BOARD_PAGE * pageSize);
  // The viewer's own place: their rank, and the page it's on while that's within the boards' depth.
  const myIndex = q.me ? kept.findIndex((r) => r.steamId === q.me) : -1;
  const mine = myIndex < 0 ? null : { rank: myIndex + 1, page: myIndex < total ? Math.floor(myIndex / pageSize) + 1 : null };

  const start = (page - 1) * pageSize;
  const slice = kept.slice(start, start + pageSize);
  const avatars = await warcon().steamProfiles(slice.map((r) => r.steamId));
  const hidden = presenceHidden();
  const rows: LeaderRow[] = slice.map((r, i) => ({
    rank: start + i + 1,
    steamId: r.steamId,
    name: r.name,
    avatarUrl: avatars[r.steamId]?.avatar || null,
    kills: r.kills,
    deaths: r.deaths,
    headshots: r.headshots,
    playtime: r.minutes * 60,
    matches: r.matches,
    wins: r.wins,
    cash: r.cash,
    value: metricValue(q.metric, r),
    // "Last seen just now" would say they're playing.
    lastSeen: hidden.has(r.steamId) ? null : sec(r.lastSeen),
  }));
  return loaded({ rows, total, pageSize, mine }, board.stale || banned.stale);
}

/**
 * Every player on the network's board for a period, org-banned players removed: the same cached
 * export the default (kills) leaderboard reads, so it costs Warcon nothing more. Throws when the
 * export or the ban list is unavailable.
 */
async function orgBoard(period: Period): Promise<{ rows: WBoardRow[]; stale: boolean }> {
  const ids = await visibleIds(null);
  if (!ids.length) return { rows: [], stale: false };
  const banned = await orgBannedIds();
  const board =
    period === 's2' || period === 's3'
      ? await keptSeason(period, ids, 'kills', banned.ids)
      : await keptFromExport(ids[0], { scope: 'org', range: period, sort: 'kills' }, banned.ids);
  return { rows: board.kept, stale: board.stale || banned.stale };
}

/** Season two and three players' names by Steam id (staff balance page: names and clan tags for the stored rounds). */
export async function seasonNames(): Promise<Map<string, string>> {
  const [two, three] = await Promise.all([orgBoard('s2'), orgBoard('s3')]);
  return new Map([...two.rows, ...three.rows].map((r) => [r.steamId, r.name]));
}

/** The clan table for a period: tags carried by MIN_CLAN_SIZE or more players, best first. */
export async function clans(period: Period, sort: ClanSort = 'kills'): Promise<Loaded<Clan[]>> {
  const { rows, stale } = await orgBoard(period);
  return loaded(groupClans(rows, sort), stale);
}

/** One clan for a period, its members' Steam pictures, and which of them are playing now. Null: no such clan. */
export async function clan(tag: string, period: Period): Promise<Loaded<{ clan: Clan; rank: number; of: number; avatars: Record<string, string | null>; online: (LivePlayer & { serverId: string; serverName: string; serverSlug: string })[] }> | null> {
  const [{ rows, stale }, servers] = await Promise.all([orgBoard(period), getServers().catch(() => null)]);
  const all = groupClans(rows, 'kills');
  const i = all.findIndex((c) => c.tag === tag);
  if (i < 0) return null;
  const hidden = presenceHidden();
  const found = { ...all[i], members: all[i].members.map((m) => (hidden.has(m.steamId) ? { ...m, lastSeen: null } : m)) };
  const ids = new Set(found.members.map((m) => m.steamId));
  const profiles = await warcon().steamProfiles(found.members.slice(0, 100).map((m) => m.steamId));
  const avatars = Object.fromEntries(found.members.map((m) => [m.steamId, profiles[m.steamId]?.avatar || null]));
  const online = (servers?.data ?? []).flatMap((s) =>
    s.players
      .filter((p) => ids.has(p.steamId) || clanTag(p.name) === tag)
      .map((p) => ({ ...p, serverId: s.id, serverName: s.shortName, serverSlug: s.slug })),
  );
  return loaded({ clan: found, rank: i + 1, of: all.length, avatars, online }, stale || !!servers?.stale);
}



/**
 * Where each friend is: playing now (from the cached live server list) or when last seen (from the
 * in-memory player list). Costs Warcon nothing per friend; Steam pictures come from their own cache.
 */
export async function friendsStatus(steamIds: string[]): Promise<Loaded<FriendStatus[]>> {
  const ids = [...new Set(steamIds.filter((id) => /^\d{17}$/.test(id)))].slice(0, MAX_FRIENDS);
  // Unmasked: these are the viewer's accepted friends, who may see where they are.
  const servers = await getServers({ unmasked: true }).catch(() => null);
  const onlineAt = new Map<string, NonNullable<FriendStatus['online']> & { name: string }>();
  for (const s of servers?.data ?? []) {
    for (const p of s.players) {
      onlineAt.set(p.steamId, { serverId: s.id, serverName: s.shortName, serverSlug: s.slug, faction: p.faction, kills: p.kills, deaths: p.deaths, name: p.name });
    }
  }
  const index = searchIndex(async () => (await serverList()).list[0].id);
  const hits = new Map(await Promise.all(ids.map(async (id) => [id, await index.hit(id).catch(() => null)] as const)));
  // Steam pictures only for players the site already knows: anyone can call this with any ids,
  // and an unknown one would cost a Steam lookup and push a real player's picture out of the cache.
  const known = ids.filter((id) => onlineAt.has(id) || hits.get(id));
  const profiles = known.length ? await warcon().steamProfiles(known).catch(() => ({}) as Awaited<ReturnType<WarconApi['steamProfiles']>>) : {};
  const rows = ids.map((steamId): FriendStatus => {
    const live = onlineAt.get(steamId);
    const hit = hits.get(steamId);
    const { name: liveName, ...online } = live ?? { name: null };
    return {
      steamId,
      name: liveName ?? hit?.name ?? null,
      avatarUrl: profiles[steamId]?.avatar || null,
      online: live ? (online as FriendStatus['online']) : null,
      lastSeen: live ? Math.floor(Date.now() / 1000) : sec(hit?.lastSeen),
    };
  });
  return loaded(rows, !servers || servers.stale, servers ? [] : ['servers']);
}

/** A member's friends page: accepted friends with where they are, and requests both ways. */
export async function friendsPage(discordId: string): Promise<{
  friends: { discordId: string; status: FriendStatus }[];
  incoming: { discordId: string; steamId: string; name: string | null; since: number }[];
  outgoing: { discordId: string; steamId: string; name: string | null; since: number }[];
  stale: boolean;
}> {
  const store = accounts()?.store;
  if (!store) return { friends: [], incoming: [], outgoing: [], stale: false };
  const steamOf = (id: string) => store.byDiscord(id)?.steamId ?? null;
  const people = async (rows: { other: string; since: number }[]) =>
    Promise.all(
      rows
        .map((r) => ({ ...r, steamId: steamOf(r.other) }))
        .filter((r): r is { other: string; since: number; steamId: string } => !!r.steamId)
        .map(async (r) => ({ discordId: r.other, steamId: r.steamId, name: await playerName(r.steamId), since: r.since })),
    );
  const accepted = store.friendsOf(discordId).map((f) => ({ discordId: f.other, steamId: steamOf(f.other) })).filter((f): f is { discordId: string; steamId: string } => !!f.steamId);
  const [status, incoming, outgoing] = await Promise.all([
    accepted.length ? friendsStatus(accepted.map((f) => f.steamId)) : Promise.resolve(loaded<FriendStatus[]>([])),
    people(store.incoming(discordId)),
    people(store.outgoing(discordId)),
  ]);
  const byId = new Map(status.data.map((f) => [f.steamId, f]));
  return {
    friends: accepted.filter((f) => byId.has(f.steamId)).map((f) => ({ discordId: f.discordId, status: byId.get(f.steamId)! })),
    incoming,
    outgoing,
    stale: status.stale,
  };
}

/** What's new for a member on /friends: requests waiting on them, and theirs accepted since they last looked. */
export async function friendNews(discordId: string): Promise<{ incoming: number; accepted: { steamId: string; name: string | null }[] }> {
  const store = accounts()?.store;
  if (!store) return { incoming: 0, accepted: [] };
  const steamOf = (id: string) => store.byDiscord(id)?.steamId ?? null;
  const incoming = store.incoming(discordId).filter((r) => steamOf(r.other)).length;
  const ids = store.acceptedSince(discordId).map((r) => steamOf(r.other)).filter((id): id is string => !!id);
  const accepted = await Promise.all(ids.map(async (steamId) => ({ steamId, name: await playerName(steamId) })));
  return { incoming, accepted };
}

/** Friends read for the friends heatmap; each costs one (cached) career lookup. */
const FRIEND_TIMES_MAX = 40;

/**
 * When a member's friends were on: each friend's recent rounds (Warcon's last few per player) from
 * the last 30 days, as the stretch of each round they played. Only for the member's accepted friends,
 * who may see where each other play.
 */
export async function friendTimes(steamIds: string[]): Promise<Loaded<{ steamId: string; start: number; end: number }[]>> {
  const { list } = await serverList();
  const anchor = list[0]?.id;
  if (!anchor || !steamIds.length) return loaded([]);
  const shown = new Set(list.map((s) => s.id));
  const from = Math.floor(Date.now() / 1000) - 30 * 86400;
  const ids = steamIds.slice(0, FRIEND_TIMES_MAX);
  const careers = await Promise.all(ids.map((id) => warcon().career(anchor, id).catch(() => null)));
  const out: { steamId: string; start: number; end: number }[] = [];
  careers.forEach((c, i) => {
    for (const m of c?.value.last ?? []) {
      const started = sec(m.startedAt);
      if (!started || !shown.has(m.serverId) || m.seconds <= 0) continue;
      const ended = sec(m.endedAt);
      // They may have joined late: count their time back from the end of a finished round.
      const start = ended ? Math.max(started, ended - m.seconds) : started;
      const end = ended ?? started + m.seconds;
      if (end >= from) out.push({ steamId: ids[i], start, end });
    }
  });
  const failed = careers.some((c) => c == null);
  return loaded(out, careers.some((c) => c?.stale), failed ? ['careers'] : []);
}

/** Warcon's floor for the career rank: players with less time on are not ranked. */
const RANK_FLOOR_MINUTES = 60;

/**
 * Warcon's all-time kills rank with org-banned players left out, so it agrees with the boards.
 * Warcon ranks a player 1 + the players (an hour or more on) with more kills; this subtracts the
 * banned ones among them, read from the board export the search index already holds. A banned
 * player is unranked. 'unavailable' when the ban list or the export can't be read.
 */
export async function adjustedRank(warconRank: number | null, steamId: string): Promise<number | null | 'unavailable'> {
  if (warconRank === null) return null;
  let banned;
  try {
    banned = await orgBannedIds();
  } catch {
    return 'unavailable';
  }
  if (banned.ids.has(steamId)) return null;
  const all = await searchIndex(async () => (await serverList()).list[0].id).snapshot();
  if (all === 'warming') return 'unavailable';
  const me = all.find((h) => h.steamId === steamId);
  if (!me) return 'unavailable';
  const bannedAbove = all.filter((h) => banned.ids.has(h.steamId) && h.minutes >= RANK_FLOOR_MINUTES && h.kills > me.kills).length;
  return Math.max(1, warconRank - bannedAbove);
}

/** Loads or refreshes the search index in the background, so no visitor or /lookup waits on it. */
export async function warmSearchIndex(): Promise<void> {
  await searchIndex(async () => (await serverList()).list[0].id).snapshot();
}

/**
 * A player's name from the in-memory search index: no Warcon player lookup, so pages that only
 * need a name (/account, /admin) cost Warcon nothing during a rush. Null outside the top 10,000.
 */
export async function playerName(steamId: string): Promise<string | null> {
  try {
    return await searchIndex(async () => (await serverList()).list[0].id).name(steamId);
  } catch {
    return null;
  }
}

export async function searchPlayers(q: string): Promise<PlayerSearchRow[] | 'warming'> {
  const idx = searchIndex(async () => (await serverList()).list[0].id);
  const hits = await idx.search(q);
  if (hits === 'warming') return hits;
  const avatars = await warcon().steamProfiles(hits.map((h) => h.steamId));
  return hits.map((h) => ({ steamId: h.steamId, name: h.name, avatarUrl: avatars[h.steamId]?.avatar || null, lastSeen: sec(h.lastSeen), matchedAlias: null }));
}

/**
 * Fills in Steam pictures. Warcon's player list always says steam: null, so rows built from it
 * ask the Steam profile lookup (cached per player for a day; never throws).
 */
export async function withAvatars<T extends { steamId: string; avatarUrl?: string | null }>(rows: T[]): Promise<T[]> {
  const missing = rows.filter((r) => !r.avatarUrl).map((r) => r.steamId);
  if (!missing.length) return rows;
  const pics = await warcon().steamProfiles(missing);
  return rows.map((r) => (r.avatarUrl ? r : { ...r, avatarUrl: pics[r.steamId]?.avatar || null }));
}

export async function recentPlayers(limit = 30): Promise<Loaded<PlayerSearchRow[]>> {
  const { list } = await serverList();
  const r = await fanOut(list.map((s) => s.id), (id) => warcon().seen(id, { limit }));
  const seen = new Map<string, PlayerSearchRow>();
  const hidden = presenceHidden();
  for (const p of mergeNewest(r.ok.map((o) => o.value), (p) => Date.parse(p.lastSeen), limit * list.length)) {
    if (!seen.has(p.steamId) && !hidden.has(p.steamId)) seen.set(p.steamId, { steamId: p.steamId, name: p.name, avatarUrl: p.steam?.avatar || null, lastSeen: sec(p.lastSeen), matchedAlias: null });
  }
  return loaded(await withAvatars([...seen.values()].slice(0, limit)), r.stale, r.failed);
}

function killRow(k: WKill, serverId: string, serverName: string): KillRow {
  return {
    eventId: k.eventId,
    serverId,
    serverName,
    ts: sec(k.ts)!,
    cursor: `${k.ts}~${k.eventTime}`,
    killerSteamId: k.killer?.steamId ?? null,
    killerName: k.killer?.name ?? null,
    victimSteamId: k.victim.steamId,
    victimName: k.victim.name,
    cause: k.cause,
    distance: k.distanceM,
    headshot: k.headshot ? 1 : 0,
    suicide: k.suicide ? 1 : 0,
    teamkill: k.teamKill ? 1 : 0,
    tags: k.tags.join(','),
  };
}

export async function getPlayer(steamId: string): Promise<Loaded<PlayerProfile> | null> {
  const { list } = await serverList();
  const anchor = list[0]?.id;
  if (!anchor) return null;
  let dossier, career;
  try {
    [dossier, career] = await Promise.all([warcon().dossier(anchor, steamId), warcon().career(anchor, steamId)]);
  } catch (e) {
    if ((e as { kind?: string }).kind === 'not_found') return null;
    throw e;
  }
  const d = dossier.value;
  const c = career.value;
  const [victims, nemeses] = await Promise.all([
    withAvatars((d.combat?.victims ?? []).map((v) => ({ steamId: v.steamId, name: v.name, avatarUrl: null, count: v.kills }))),
    withAvatars((d.combat?.nemeses ?? []).map((v) => ({ steamId: v.steamId, name: v.name, avatarUrl: null, count: v.deaths }))),
  ]);
  if (!d.summary.firstSeen && c.matches === 0) return null;
  const nameOf = new Map(list.map((s) => [s.id, s.name]));
  // SERVER_IDS hides servers everywhere, including a player's history on them.
  const shown = (serverId: string) => nameOf.has(serverId);
  const group = (g: { key: string; matches: number; wins: number; kills: number; deaths: number }) => ({ key: g.key, matches: g.matches, wins: g.wins, kills: g.kills, deaths: g.deaths });
  const othersHidden = new Set([...presenceHidden()].filter((id) => id !== steamId));
  const nowS = Math.floor(Date.now() / 1000);
  const profile: PlayerProfile = {
      steamId,
      name: d.name,
      avatarUrl: d.steam?.avatar || null,
      firstSeen: sec(d.summary.firstSeen),
      lastSeen: sec(d.summary.lastSeen),
      aliases: d.names.filter((n) => n !== d.name),
      totals: {
        kills: c.kills, deaths: c.deaths, headshots: c.headshots, suicides: d.combat?.suicides ?? 0,
        teamkills: d.combat?.teamKills ?? 0, playtime: c.minutes * 60, longest: c.longestM ?? 0,
        matches: c.matches, wins: c.wins, losses: c.losses, draws: c.draws,
        vehicleKills: c.vehicleKills ?? 0, killStreak: c.killStreak ?? 0,
      },
      rank: await adjustedRank(c.rank.org, steamId),
      streak: c.streak,
      onlineOn: d.online && shown(d.online.serverId) ? { ...d.online, serverName: nameOf.get(d.online.serverId)! } : null,
      weapons: (d.combat?.causes ?? []).map((w) => ({ cause: w.cause, kills: w.kills })),
      victims,
      nemeses,
      servers: d.perServer.filter((p) => shown(p.serverId)).map((p) => ({ serverId: p.serverId, name: serverNameOf(p.serverName), playtime: p.minutes * 60, kills: p.kills })),
      matches: c.last.filter((m) => shown(m.serverId)).map((m) => ({
        matchId: m.matchId, serverId: m.serverId, serverName: shortNameOf(nameOf.get(m.serverId) ?? m.serverName),
        map: m.map ?? '', startedAt: sec(m.startedAt)!, endedAt: sec(m.endedAt), faction: m.faction, result: m.result,
        kills: m.kills, deaths: m.deaths, timePlayed: m.seconds,
      })),
      maps: c.maps.map(group),
      factions: c.factions.map(group),
      // Other hidden members in their recent kills go unnamed; the profile page decides about them.
      recentKills: (d.combat?.recent ?? []).filter((k) => shown(k.serverId)).map((k) => maskKill(killRow(k, k.serverId, shortNameOf(k.serverName)), othersHidden, nowS)),
  };
  // Warcon no longer counts the deleted retired servers: put their earlier play back into all time.
  const before = snapshot('before', steamId);
  const full = before === 'unavailable' ? profile : withRetired(profile, before);
  if (full !== profile) [full.victims, full.nemeses] = await Promise.all([withAvatars(full.victims), withAvatars(full.nemeses)]);
  return loaded(full, dossier.stale || career.stale);
}

/** One season's slice of a profile (see seasons.ts); 'unavailable' without its snapshot. */
export async function playerSeason(player: PlayerProfile, season: Exclude<Season, 'all'>): Promise<SeasonView | 'unavailable'> {
  const snap = snapshot(snapshotOf(season), player.steamId);
  if (snap === 'unavailable') return 'unavailable';
  const { list } = await serverList();
  const view = seasonView(player, snap, season, {
    name: new Map(list.map((s) => [s.id, s.name])),
    short: new Map(list.map((s) => [s.id, shortNameOf(s.name)])),
  });
  if (isFrozen(season)) {
    const [victims, nemeses] = await Promise.all([withAvatars(view.profile.victims), withAvatars(view.profile.nemeses)]);
    view.profile = { ...view.profile, victims, nemeses };
  }
  return view;
}

export async function recentKills(q: { serverId?: string | null; steamId?: string; limit?: number; before?: string | null; kind?: KillKind; cause?: string; minM?: number | null }): Promise<Loaded<KillRow[]>> {
  const { list } = await serverList();
  const servers = q.serverId ? list.filter((s) => s.id === q.serverId) : list;
  const limit = q.limit ?? 50;
  const [ts, eventTime] = (q.before ?? '').split('~');
  const before = q.serverId && ts ? { ts, eventTime: Number(eventTime) || 0 } : null;
  const r = await fanOut(servers.map((s) => s.id), (id) =>
    warcon().kills(id, { limit, before, player: q.steamId, kind: q.kind, cause: q.cause, minM: q.minM }),
  );
  const lists = r.ok.map(({ id, value }) => value.kills.map((k) => killRow(k, id, shortNameOf(list.find((s) => s.id === id)!.name))));
  const hidden = presenceHidden();
  const now = Math.floor(Date.now() / 1000);
  const rows = mergeNewest(lists, (k) => k.ts, limit);
  // One hidden player's own feed would say where they are even with their name masked: leave out
  // their last RECENT_S entirely (no caller filters by player today; this keeps any future one safe).
  if (q.steamId && hidden.has(q.steamId)) return loaded(rows.filter((k) => now - k.ts > RECENT_S), r.stale, r.failed);
  return loaded(rows.map((k) => maskKill(k, hidden, now)), r.stale, r.failed);
}

function matchRow(m: WMatchSummary, serverId: string, serverName: string, colours: Map<string, string | null>): MatchRow {
  return {
    id: m.id,
    serverId,
    serverName,
    map: m.map ?? '',
    experiences: m.experiences ? m.experiences.split(',').map((e) => e.trim()).filter(Boolean) : [],
    lighting: m.lighting,
    startedAt: sec(m.startedAt)!,
    endedAt: sec(m.endedAt),
    winner: m.winner,
    scores: (m.finalScores ?? []).map((f) => ({ name: f.name, score: f.score, colorHex: colours.get(f.name) ?? '' })),
    peakPlayers: m.peakPlayers,
    players: m.players,
  };
}

/** A function giving a round's time with people on (playedSeconds) from each server's last 7 days of
 *  population; null when that history is missing or doesn't reach back to the round. */
async function timePlayed(serverIds: string[]) {
  const pop = await fanOut(serverIds, (id) => warcon().analytics(id, '7d'));
  return (id: string, startedAt: number, endedAt: number) => {
    const a = pop.ok.find((o) => o.id === id)?.value;
    if (!a) return null;
    const points = a.population.filter((p) => p.avg != null).map((p) => ({ ts: sec(p.ts)!, players: p.avg! }));
    if (!points.length || points[0].ts > startedAt) return null;
    return playedSeconds(startedAt, endedAt, points, a.bucketSeconds);
  };
}

/** Pages only for one server: across all servers, the newest `limit` merged from each one's page 1
 *  (merging deeper pages per server would skip or repeat matches). */
/** q.played: also work out each round's time with people on (one more cached Warcon call per server). */
export async function listMatches(q: { serverId?: string | null; limit?: number; page?: number; played?: boolean } = {}) {
  const { list } = await serverList();
  const servers = q.serverId ? list.filter((s) => s.id === q.serverId) : list;
  const limit = q.limit ?? 50;
  const page = q.serverId ? (q.page ?? 1) : 1;
  const r = await fanOut(servers.map((s) => s.id), (id) => warcon().matches(id, page));
  const lists = r.ok.map(({ id, value }) => {
    const colours = new Map(value.live.map((f) => [f.name, f.colorHex]));
    return value.matches.map((m) => matchRow(m, id, shortNameOf(list.find((s) => s.id === id)!.name), colours));
  });
  const pages = q.serverId ? Math.max(1, ...r.ok.map((o) => o.value.pages)) : 1;
  const rows = mergeNewest(lists, (m) => m.startedAt, limit);
  if (q.played) {
    const playedIn = await timePlayed(r.ok.map((o) => o.id));
    const now = Math.floor(Date.now() / 1000);
    for (const m of rows) m.playedSeconds = playedIn(m.serverId, m.startedAt, m.endedAt ?? now);
  }
  return loaded({ rows, pages }, r.stale, r.failed);
}

/** Match list pages read for a server's wins by map: about the last few hundred rounds. */
const MAP_WIN_PAGES = 6;

/** Which faction wins on which map on one server, this season. */
export async function mapWinRates(serverId: string): Promise<Loaded<MapWins[]>> {
  const { list } = await serverList();
  if (!list.some((s) => s.id === serverId)) return loaded([]);
  const first = await warcon().matches(serverId, 1);
  const pages = Math.min(MAP_WIN_PAGES, first.value.pages);
  // A later page that fails just leaves its rounds out.
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, pages - 1) }, (_, i) => warcon().matches(serverId, i + 2).catch(() => null)),
  );
  const all = [first, ...rest].filter((r) => r != null);
  const rows = all
    .flatMap((r) => r.value.matches)
    .map((m) => ({ map: m.map ?? '', winner: m.winner, endedAt: sec(m.endedAt), peakPlayers: m.peakPlayers, startedAt: sec(m.startedAt)! }))
    .filter((m) => m.startedAt >= SEASON_THREE_START);
  return loaded(mapWins(rows), all.some((r) => r.stale), rest.some((r) => r == null) ? [serverId] : []);
}

/** A round's kills are read this many pages of 200 at most (2,000 kills): a long, full round. */
const MATCH_KILL_PAGES = 10;

/** Every kill of one match, newest first, paging back through Warcon's 200 at a time. */
async function matchKills(serverId: string, matchId: number, total: number, ttl: number): Promise<{ value: { kills: WKill[] }; stale: boolean }> {
  const all: WKill[] = [];
  let stale = false;
  let before: { ts: string; eventTime: number } | null = null;
  for (let p = 0; p < MATCH_KILL_PAGES; p++) {
    const r = await warcon().kills(serverId, { match: matchId, limit: 200, before }, { ttl });
    stale ||= r.stale;
    all.push(...r.value.kills);
    const last = r.value.kills.at(-1);
    if (r.value.kills.length < 200 || !last || all.length >= total) break;
    before = { ts: last.ts, eventTime: last.eventTime };
  }
  return { value: { kills: all }, stale };
}

/**
 * A round's kills, oldest first, packed small for the replay (lib/replay.ts): people masked as the
 * kill feed is, and one short row per kill.
 */
export function replayOf(raw: WKill[], masked: KillRow[]): ReplayData {
  const people: ReplayData['people'] = [];
  const causes: string[] = [];
  const personAt = new Map<string, number>();
  const causeAt = new Map<string, number>();
  const person = (steamId: string | null, name: string | null, faction: string | null) => {
    // Hidden players stay one anonymous person per faction: never told apart.
    const key = steamId ? `id:${steamId}` : `anon:${name}:${faction}`;
    let i = personAt.get(key);
    if (i == null) {
      i = people.push({ steamId, name: name ?? 'Unknown', faction }) - 1;
      personAt.set(key, i);
    }
    return i;
  };
  const kills: ReplayData['kills'] = [];
  for (let n = raw.length - 1; n >= 0; n--) {
    const k = raw[n];
    const m = masked[n];
    const killer = k.killer ? person(m.killerSteamId, m.killerName, k.killer.faction) : -1;
    const victim = person(m.victimSteamId, m.victimName, k.victim.faction);
    let cause = -1;
    if (k.cause) {
      cause = causeAt.get(k.cause) ?? causes.push(k.cause) - 1;
      causeAt.set(k.cause, cause);
    }
    const flags = (k.headshot ? 1 : 0) | (k.teamKill ? 2 : 0) | (k.suicide ? 4 : 0);
    kills.push([Math.max(0, Math.round(k.eventTime)), killer, victim, cause, flags, k.distanceM != null ? Math.round(k.distanceM) : -1]);
  }
  kills.sort((a, b) => a[0] - b[0]);
  return { people, causes, kills };
}

/** A finished round's whole kill feed, unmasked: for history.db's refrag counts only, never shown as is. */
export async function roundKills(serverId: string, matchId: number): Promise<WKill[]> {
  const v = (await warcon().match(serverId, matchId)).value;
  return (await matchKills(serverId, matchId, v.kills, TTL.endedMatch)).value.kills;
}

export async function getMatch(serverId: string, matchId: number) {
  const { list } = await serverList();
  const server = list.find((s) => s.id === serverId);
  if (!server) return null;
  let view;
  try {
    view = await warcon().match(serverId, matchId);
  } catch (e) {
    if ((e as { kind?: string }).kind === 'not_found') return null;
    throw e;
  }
  const v = view.value;
  const colours = new Map(v.factions.map((f) => [f.name, f.colorHex]));
  // The match is still worth showing without its kill feed.
  let kills: { value: { kills: WKill[] }; stale: boolean };
  try {
    kills = await matchKills(serverId, matchId, v.kills, v.match.endedAt ? TTL.endedMatch : TTL.stats);
  } catch (e) {
    console.error('[data] match kills failed:', e instanceof Error ? e.message : e);
    kills = { value: { kills: [] }, stale: true };
  }
  const killRows = kills.value.kills.map((k) => killRow(k, serverId, shortNameOf(server.name)));
  const roundSeconds = Math.max(v.timeline.at(-1)?.[0] ?? 0, (sec(v.match.endedAt) ?? Math.floor(Date.now() / 1000)) - sec(v.match.startedAt)!);
  const flow = momentum(
    kills.value.kills.map((k) => ({ t: k.eventTime, faction: k.killer?.faction ?? null, own: k.teamKill || k.suicide })),
    v.factions.map((f) => f.name),
    roundSeconds,
  );
  const weaponCounts = new Map<string, number>();
  for (const k of killRows) if (k.cause) weaponCounts.set(k.cause, (weaponCounts.get(k.cause) ?? 0) + 1);
  const lines: MatchPlayerRow[] = v.lines.map((l) => ({
    steamId: l.steamId, name: l.name, faction: l.faction, kills: l.kills, deaths: l.deaths, headshots: l.headshots,
    longest: l.longestM ?? 0, cash: l.cashDelta, timePlayed: l.seconds, killStreak: l.killStreak,
  }));
  // Hidden members aren't named in a round that's on or just ended (lib/server/presence.ts).
  const hidden = presenceHidden();
  const now = Math.floor(Date.now() / 1000);
  const recent = recentRound(sec(v.match.endedAt), now);
  const awards: MatchAward[] = recent ? v.awards.map((a) => maskAward(a, hidden)) : v.awards;
  const masked = killRows.map((k) => maskKill(k, hidden, now));
  return loaded(
    {
      match: matchRow(v.match, serverId, shortNameOf(server.name), colours),
      lines: recent ? lines.map((l) => maskLine(l, hidden)) : lines,
      timeline: v.timeline,
      factions: v.factions,
      awards,
      kills: masked,
      replay: replayOf(kills.value.kills, masked),
      momentum: kills.value.kills.length ? flow : null,
      weapons: [...weaponCounts].map(([cause, n]) => ({ cause, kills: n })).sort((a, b) => b.kills - a.kills).slice(0, 8),
    },
    view.stale || kills.stale,
  );
}

export async function serverTotals(serverId: string) {
  if (!(await visibleIds(serverId)).length) return loaded({ uniquePlayers: 0, matches: 0, kills: 0, headshots: 0, peak: 0 });
  const { value, stale } = await warcon().analytics(serverId, '7d');
  return loaded(
    { uniquePlayers: value.summary.uniquePlayers, matches: value.summary.matches, kills: value.combat?.kills ?? 0, headshots: value.combat?.headshots ?? 0, peak: value.summary.peakPlayers },
    stale,
  );
}

export async function factionWins(serverId: string | null) {
  const ids = await visibleIds(serverId);
  const r = await fanOut(ids, (id) => warcon().analytics(id, '7d'));
  const wins = new Map<string, number>();
  for (const { value } of r.ok) for (const t of value.wins.teams) wins.set(t.name, (wins.get(t.name) ?? 0) + t.wins);
  return loaded([...wins].map(([faction, n]) => ({ faction, wins: n })).sort((a, b) => b.wins - a.wins), r.stale, r.failed);
}

export async function headToHead(a: string, b: string) {
  const { list } = await serverList();
  const count = async (killer: string, victim: string) => {
    const r = await fanOut(list.map((s) => s.id), (id) => warcon().kills(id, { killer, victim, limit: 1, count: true }, { ttl: TTL.stats }));
    return { n: r.ok.reduce((s, o) => s + (o.value.total ?? 0), 0), stale: r.stale, failed: r.failed };
  };
  const [ab, ba] = await Promise.all([count(a, b), count(b, a)]);
  return loaded({ aKills: ab.n, bKills: ba.n }, ab.stale || ba.stale, [...new Set([...ab.failed, ...ba.failed])]);
}

/** Shots at least this long are searched for the longest-shot records. */
const RECORD_MIN_M = 500;
/**
 * Longer "shots" are the game logging a wrong distance, not shots: on TEG's servers (Oct 2026)
 * 1,267 rifle kills fell between 500 and 1,000 m, none between 1,000 and 1,500, then 18 scattered
 * from 1.5 to 3.9 km (a Galil at 3.96 km). Their tags don't set them apart, so distance has to.
 */
const RECORD_MAX_M = 1200;
/** Records move slowly: each search is cached this long. */
const RECORDS_TTL = 30 * 60_000;
const RECORD_ROWS = 10;

/**
 * The records page. Longest shots: each rifle and machine gun searched for kills of 500 m or more on
 * every server (Warcon has fewer than 200 per gun, so the search covers all time), the top ten
 * kept. Kill streaks, vehicle kills and headshots: the all-time board export. Today: Warcon's
 * last-24-hours top killers, added up across servers. Org-banned players are left out throughout.
 */
export async function records(): Promise<Loaded<Records>> {
  const { list } = await serverList();
  if (!list.length) return loaded({ longestShots: [], streaks: [], vehicleKills: [], headshots: [], today: [] });
  const banned = await orgBannedIds();
  const nameOf = new Map(list.map((s) => [s.id, shortNameOf(s.name)]));
  let stale = banned.stale;
  const missing = new Set<string>();

  const hidden = presenceHidden();
  const nowS = Math.floor(Date.now() / 1000);
  const searches = list.flatMap((s) => RECORD_CAUSES.map((cause) => ({ serverId: s.id, cause })));
  const found = await mapLimited(searches, 4, async ({ serverId, cause }) => {
    try {
      const r = await warcon().kills(serverId, { limit: 200, cause, minM: RECORD_MIN_M }, { ttl: RECORDS_TTL });
      stale ||= r.stale;
      return r.value.kills.map((k) => ({ k, serverId }));
    } catch {
      missing.add(serverId);
      return [];
    }
  });
  const seen = new Set<string>();
  const longestShots: RecordShot[] = found
    .flat()
    .filter(({ k, serverId }) => {
      const key = `${serverId}:${k.eventId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      const m = k.distanceM ?? 0;
      // An exploding vehicle took the victim, not the bullet.
      const blast = k.tags.some((t) => /vehicleexplosion$/i.test(t));
      return k.killer && !k.teamKill && !k.suicide && !blast && m >= RECORD_MIN_M && m <= RECORD_MAX_M && !banned.ids.has(k.killer.steamId);
    })
    .sort((a, b) => b.k.distanceM! - a.k.distanceM!)
    .slice(0, RECORD_ROWS)
    .map(({ k, serverId }) => {
      const ts = sec(k.ts)!;
      // A recent shot says where its players were: hidden members go unnamed, as in every kill feed.
      const recent = nowS - ts <= RECENT_S;
      const killerHidden = recent && hidden.has(k.killer!.steamId);
      return {
        steamId: killerHidden ? '' : k.killer!.steamId,
        name: killerHidden ? HIDDEN_NAME : k.killer!.name,
        victim: recent && hidden.has(k.victim.steamId) ? HIDDEN_NAME : k.victim.name,
        cause: k.cause ?? '',
        distance: k.distanceM!,
        ts,
        serverId,
        serverName: nameOf.get(serverId) ?? serverId,
      };
    });

  let board: WBoardRow[] = [];
  try {
    const ex = await warcon().boardExport(list[0].id, { scope: 'org', range: 'all', sort: 'kills' });
    stale ||= ex.stale;
    board = ex.value.filter((r) => !banned.ids.has(r.steamId));
  } catch (e) {
    console.error('[records] board export failed:', e instanceof Error ? e.message : e);
    missing.add('board');
  }
  const top = (pick: (r: WBoardRow) => number) =>
    [...board].sort((a, b) => pick(b) - pick(a)).filter((r) => pick(r) > 0).slice(0, RECORD_ROWS).map((r) => ({ steamId: r.steamId, name: r.name, avatarUrl: null, value: pick(r) }));

  const day = await fanOut(list.map((s) => s.id), (id) => warcon().analytics(id, '24h'));
  stale ||= day.stale;
  for (const id of day.failed) missing.add(id);
  const todayKills = new Map<string, { name: string; kills: number }>();
  for (const { value } of day.ok) {
    for (const p of value.combat?.players ?? []) {
      if (banned.ids.has(p.steamId)) continue;
      const had = todayKills.get(p.steamId);
      todayKills.set(p.steamId, { name: p.name, kills: (had?.kills ?? 0) + p.kills });
    }
  }
  const today = [...todayKills].map(([steamId, p]) => ({ steamId, name: p.name, avatarUrl: null, value: p.kills })).sort((a, b) => b.value - a.value).slice(0, RECORD_ROWS);

  const withPics = async (rows: RecordRow[]) => withAvatars(rows);
  const [streaks, vehicleKills, headshots, todayRows] = await Promise.all([
    withPics(top((r) => r.killStreak)),
    withPics(top((r) => r.vehicleKills)),
    withPics(top((r) => r.headshots)),
    withPics(today),
  ]);
  return loaded({ longestShots, streaks, vehicleKills, headshots, today: todayRows }, stale, [...missing]);
}

/** Rounds that have ended, from each visible server's first match page, for the round poster. */
export async function endedRounds(): Promise<import('./rounds').EndedRound[]> {
  const { list } = await serverList();
  const r = await fanOut(list.map((s) => s.id), (id) => warcon().matches(id, 1));
  // Population, for each round's time played; without it a round posts its start-to-end time.
  const playedIn = await timePlayed(r.ok.map((o) => o.id));
  return r.ok.flatMap(({ id, value }) =>
    value.matches
      .filter((m) => m.endedAt)
      .map((m) => ({
        serverId: id,
        serverName: shortNameOf(list.find((s) => s.id === id)!.name),
        matchId: m.id,
        map: m.map ?? '',
        startedAt: sec(m.startedAt)!,
        endedAt: sec(m.endedAt)!,
        peakPlayers: m.peakPlayers ?? 0,
        winner: m.winner ?? null,
        scores: (m.finalScores ?? []).map((f) => ({ name: f.name, score: f.score })),
        playedSeconds: playedIn(id, sec(m.startedAt)!, sec(m.endedAt)!),
      })),
  );
}

/** A finished round's awards and faction colours, for its Discord post. */
export async function roundDetail(serverId: string, matchId: number): Promise<import('./rounds').RoundDetail | null> {
  const m = await getMatch(serverId, matchId);
  if (!m) return null;
  return {
    colours: Object.fromEntries(m.data.factions.map((f) => [f.name, f.colorHex])),
    awards: m.data.awards.map((a) => ({ key: a.key, label: a.label, name: a.name, value: a.value })),
  };
}

/** Team kills are searched this many pages of 200 back per server; more than that is reported as cut off. */
export const TEAMKILL_PAGES = 5;
const TEAMKILL_TTL = 2 * 60_000;

/**
 * Every team kill on every server in the last `days`, newest first, for the staff team-kill
 * watch. `capped` names servers with more team kills in the window than the search reaches.
 */
export async function teamKills(days: 1 | 7, nowSec = Math.floor(Date.now() / 1000)): Promise<Loaded<{ rows: KillRow[]; capped: string[] }>> {
  const { list } = await serverList();
  const since = nowSec - days * 86_400;
  const missing: string[] = [];
  const capped: string[] = [];
  let stale = false;
  const lists = await Promise.all(
    list.map(async (s) => {
      const rows: KillRow[] = [];
      let before: { ts: string; eventTime: number } | null = null;
      try {
        for (let p = 0; p < TEAMKILL_PAGES; p++) {
          const r = await warcon().kills(s.id, { limit: 200, kind: 'teamKill', before }, { ttl: TEAMKILL_TTL });
          stale ||= r.stale;
          const page = r.value.kills;
          for (const k of page) if (k.teamKill && sec(k.ts)! >= since) rows.push(killRow(k, s.id, shortNameOf(s.name)));
          const last = page.at(-1);
          if (page.length < 200 || !last || sec(last.ts)! < since) return rows;
          before = { ts: last.ts, eventTime: last.eventTime };
        }
        capped.push(shortNameOf(s.name));
      } catch {
        missing.push(s.id);
      }
      return rows;
    }),
  );
  return loaded({ rows: mergeNewest(lists, (k) => k.ts, Infinity), capped }, stale, missing);
}

/** When each server's kill feed last delivered a batch (unix seconds; null: never), for the staff health panel. */
export async function killFeeds(): Promise<Loaded<{ serverId: string; shortName: string; feedAt: number | null; newestKill: number | null }[]>> {
  const { list } = await serverList();
  const r = await fanOut(list.map((s) => s.id), (id) => warcon().kills(id, { limit: 1 }));
  return loaded(
    r.ok.map(({ id, value }) => ({
      serverId: id,
      shortName: shortNameOf(list.find((s) => s.id === id)!.name),
      feedAt: sec(value.feedAt),
      newestKill: sec(value.kills[0]?.ts),
    })),
    r.stale,
    r.failed,
  );
}
