// Linked accounts: one Discord account to one Steam account, the tier its roles last granted, and
// its Discord name as last seen (shown to staff on /admin only, never on public pages), plus a log
// of what staff did on /admin. Node's built-in SQLite, one file in DATA_DIR. Role ids aren't stored.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Tier } from '@/lib/tiers';
import type { Mode } from '../rotation/pool';

export interface Link {
  discordId: string;
  steamId: string;
  tier: Tier | null;
  /** unix seconds of the last answer from Discord about this member's roles */
  checkedAt: number | null;
  /** server nickname or Discord name, as last seen; staff-only */
  discordName: string | null;
  /** a name style staff gave this account, shown while they hold a tier; null: the tier's own */
  nameStyle: string | null;
  /** "hide where I'm playing": only accepted friends see their server and recent rounds */
  hidePresence: boolean;
  /** custom profile, shown while they're Premium or staff (lib/profile-themes.ts) */
  bio: string | null;
  colour: string | null;
  featured: string[];
  linkedAt: number;
}

interface Row {
  discord_id: string;
  steam_id: string;
  tier: number | null;
  checked_at: number | null;
  linked_at: number;
  discord_name: string | null;
  name_style: string | null;
  bio: string | null;
  colour: string | null;
  featured: string | null;
  hide_presence?: number;
}

function featuredList(json: string | null): string[] {
  try {
    const v = JSON.parse(json ?? '[]');
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

const toLink = (r: Row): Link => ({
  discordId: r.discord_id,
  steamId: r.steam_id,
  tier: (r.tier as Tier | null) ?? null,
  checkedAt: r.checked_at,
  linkedAt: r.linked_at,
  discordName: r.discord_name ?? null,
  nameStyle: r.name_style ?? null,
  bio: r.bio ?? null,
  colour: r.colour ?? null,
  featured: featuredList(r.featured ?? null),
  hidePresence: r.hide_presence === 1,
});

const now = () => Math.floor(Date.now() / 1000);

export type AdminAction = 'unlink' | 'recheck' | 'style' | 'profile' | 'export' | 'slots';

export interface AdminLogEntry {
  at: number;
  adminDiscordId: string;
  action: AdminAction;
  targetDiscordId: string;
  targetSteamId: string | null;
  adminName: string | null;
  targetName: string | null;
  /** what the action set, e.g. the name style */
  detail?: string | null;
}

/** A /notify alert. players: DM when a server reaches `threshold` players. map: DM when `map` starts with `threshold`+ playing. */
export interface Alert {
  id: number;
  discordId: string;
  kind: 'players' | 'map';
  /** null: any server */
  serverId: string | null;
  threshold: number;
  map: string | null;
  /** players alerts: may fire again (the count has dropped back since the last DM) */
  armed: boolean;
  lastSent: number | null;
  /** DMs that failed in a row; at ALERT_MAX_FAILURES the member's alerts pause */
  failures: number;
  createdAt: number;
}

interface AlertRow {
  id: number;
  discord_id: string;
  kind: 'players' | 'map';
  server_id: string | null;
  threshold: number;
  map: string | null;
  armed: number;
  last_sent: number | null;
  failures: number;
  created_at: number;
}

const toAlert = (r: AlertRow): Alert => ({
  id: r.id,
  discordId: r.discord_id,
  kind: r.kind,
  serverId: r.server_id,
  threshold: r.threshold,
  map: r.map,
  armed: r.armed === 1,
  lastSent: r.last_sent,
  failures: r.failures,
  createdAt: r.created_at,
});

export class SteamTakenError extends Error {
  override name = 'SteamTakenError';
  constructor() {
    super('That Steam account is already linked to another Discord account.');
  }
}

/** The store lives on globalThis, built from another bundle's copy of the class, so `instanceof` misses; match by name. */
export const isSteamTaken = (e: unknown) => e instanceof Error && e.name === 'SteamTakenError';

/**
 * Schema changes, in order; never edit or remove one that has shipped, only append. Each runs once,
 * inside a transaction, and `PRAGMA user_version` records how many have run, so links made today
 * carry forward into whatever the queue later needs.
 */
export const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS links (
     discord_id TEXT PRIMARY KEY,
     steam_id   TEXT NOT NULL UNIQUE,
     tier       INTEGER CHECK (tier IN (1, 2, 3)),
     checked_at INTEGER,
     linked_at  INTEGER NOT NULL
   )`,
  // v2: what staff did on /admin, and who did it
  `CREATE TABLE admin_log (
     id                INTEGER PRIMARY KEY,
     at                INTEGER NOT NULL,
     admin_discord_id  TEXT NOT NULL,
     action            TEXT NOT NULL,
     target_discord_id TEXT NOT NULL,
     target_steam_id   TEXT
   )`,
  // v3: Discord names for /admin, kept current by the tier sync; names in the log outlive unlinks
  `ALTER TABLE links ADD COLUMN discord_name TEXT;
   ALTER TABLE admin_log ADD COLUMN admin_name TEXT;
   ALTER TABLE admin_log ADD COLUMN target_name TEXT;`,
  // v4: rounds already posted to Discord, so each is posted once
  `CREATE TABLE announced_rounds (
     server_id TEXT NOT NULL,
     match_id  INTEGER NOT NULL,
     at        INTEGER NOT NULL,
     PRIMARY KEY (server_id, match_id)
   )`,
  // v5: a name style staff gave the account (see lib/name-styles.ts); what a staff action set
  `ALTER TABLE links ADD COLUMN name_style TEXT;
   ALTER TABLE admin_log ADD COLUMN detail TEXT;`,
  // v6: custom profiles (Premium and staff): bio, profile colour, featured milestone badges (JSON)
  `ALTER TABLE links ADD COLUMN bio TEXT;
   ALTER TABLE links ADD COLUMN colour TEXT;
   ALTER TABLE links ADD COLUMN featured TEXT;`,
  // v7: /notify alerts: a Discord DM when a server fills up or a map starts. Anyone in the TEG
  // server may set them, linked or not, so they key on the Discord id alone.
  `CREATE TABLE alerts (
     id         INTEGER PRIMARY KEY,
     discord_id TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('players', 'map')),
     server_id  TEXT,
     threshold  INTEGER NOT NULL,
     map        TEXT,
     armed      INTEGER NOT NULL DEFAULT 1,
     last_sent  INTEGER,
     failures   INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX alerts_by_member ON alerts (discord_id);`,
  // v8: friend requests between linked members, and "hide where I'm playing" (lib/server/presence.ts)
  `ALTER TABLE links ADD COLUMN hide_presence INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE friendships (
     from_discord TEXT NOT NULL,
     to_discord   TEXT NOT NULL,
     status       TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'denied')),
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     PRIMARY KEY (from_discord, to_discord)
   );
   CREATE INDEX friendships_to ON friendships (to_discord);`,
  // v9: when each member last opened /friends, so requests accepted since can be pointed out.
  // Everyone starts as having seen what's there already.
  `ALTER TABLE links ADD COLUMN friends_seen_at INTEGER;
   UPDATE links SET friends_seen_at = CAST(strftime('%s', 'now') AS INTEGER);`,
  // v10: team balancer runs staff arm on /admin/teambalance, and every move each one made (or, in
  // watch mode, would have made). One move per player per run: the key enforces it.
  `CREATE TABLE balance_runs (
     id            INTEGER PRIMARY KEY,
     server_id     TEXT NOT NULL,
     mode          TEXT NOT NULL CHECK (mode IN ('watch', 'live')),
     status        TEXT NOT NULL CHECK (status IN ('armed', 'running', 'done', 'cancelled')),
     message       TEXT NOT NULL,
     armed_by      TEXT NOT NULL,
     armed_by_name TEXT,
     armed_at      INTEGER NOT NULL,
     match         TEXT,
     started_at    INTEGER,
     ended_at      INTEGER,
     note          TEXT
   );
   CREATE TABLE balance_moves (
     run_id       INTEGER NOT NULL,
     steam_id     TEXT NOT NULL,
     name         TEXT NOT NULL,
     from_faction TEXT NOT NULL,
     to_faction   TEXT NOT NULL,
     kind         TEXT NOT NULL CHECK (kind IN ('start', 'join')),
     before       REAL NOT NULL,
     after        REAL NOT NULL,
     at           INTEGER NOT NULL,
     sent         INTEGER NOT NULL DEFAULT 0,
     error        TEXT,
     PRIMARY KEY (run_id, steam_id)
   );`,
  // v11: the weighted map rotation on /admin/rotation. Per server: switched on or not, the rotation
  // it had before (put back when switched off), the pick for the next map and the match it was
  // made in, and each rotation entry's score.
  `CREATE TABLE rotation_servers (
     server_id  TEXT PRIMARY KEY,
     enabled    INTEGER NOT NULL DEFAULT 0,
     saved      TEXT,
     match      TEXT,
     next_key   TEXT,
     written    INTEGER NOT NULL DEFAULT 0,
     note       TEXT,
     changed_by TEXT,
     changed_at INTEGER
   );
   CREATE TABLE rotation_scores (
     server_id TEXT NOT NULL,
     entry_key TEXT NOT NULL,
     score     REAL NOT NULL,
     PRIMARY KEY (server_id, entry_key)
   );`,
  // v12: the side the team balancer gave (or left) each player it weighed up in a run, which it
  // holds them to for the match: how often it moved them back, and when it last acted on them.
  `CREATE TABLE balance_sides (
     run_id   INTEGER NOT NULL,
     steam_id TEXT NOT NULL,
     name     TEXT NOT NULL,
     faction  TEXT NOT NULL,
     held     INTEGER NOT NULL DEFAULT 0,
     at       INTEGER NOT NULL,
     PRIMARY KEY (run_id, steam_id)
   );`,
  // v13: the weighted rotation plans a few maps ahead: the keys planned after next_key, as JSON.
  // Old picks named DayStartClear, which the game plays as a random time of day: planned afresh.
  `ALTER TABLE rotation_servers ADD COLUMN later TEXT;
   UPDATE rotation_servers SET next_key = NULL WHERE next_key LIKE '%/DayStartClear';
   DELETE FROM rotation_scores WHERE entry_key LIKE '%/DayStartClear';`,
  // v14: the modifier (rotation/pool.ts MODES) the weighted rotation writes on every map.
  `ALTER TABLE rotation_servers ADD COLUMN mode TEXT NOT NULL DEFAULT 'limited';`,
];

export interface RotationServer {
  serverId: string;
  enabled: boolean;
  /** the rotation lines from before it was switched on */
  saved: string[] | null;
  /** start of the match the pick was made in */
  match: string | null;
  /** pool key of the map picked to come next */
  nextKey: string | null;
  /** pool keys planned to come after it, in order */
  later: string[];
  /** whether the pick reached the server */
  written: boolean;
  /** the game modifier written on every map */
  mode: Mode;
  /** the last problem; null when all is well */
  note: string | null;
  changedBy: string | null;
  changedAt: number | null;
}

const toRotationServer = (r: Record<string, unknown>): RotationServer => ({
  serverId: String(r.server_id),
  enabled: !!r.enabled,
  saved: r.saved ? (JSON.parse(String(r.saved)) as string[]) : null,
  match: (r.match as string | null) ?? null,
  nextKey: (r.next_key as string | null) ?? null,
  later: r.later ? (JSON.parse(String(r.later)) as string[]) : [],
  written: !!r.written,
  mode: (r.mode as Mode | undefined) ?? 'limited',
  note: (r.note as string | null) ?? null,
  changedBy: (r.changed_by as string | null) ?? null,
  changedAt: (r.changed_at as number | null) ?? null,
});

export interface BalanceRun {
  id: number;
  serverId: string;
  mode: 'watch' | 'live';
  status: 'armed' | 'running' | 'done' | 'cancelled';
  message: string;
  armedBy: string;
  armedByName: string | null;
  armedAt: number;
  /** the match it balanced */
  match: string | null;
  startedAt: number | null;
  endedAt: number | null;
  note: string | null;
}

/** The side the balancer holds a player to for the rest of a run's match. */
export interface BalanceSide {
  steamId: string;
  name: string;
  faction: string;
  /** times they switched off it and were moved back (or, watch-only, would have been) */
  held: number;
  /** unix seconds the balancer last placed or moved them */
  at: number;
}

export interface BalanceMove {
  steamId: string;
  name: string;
  from: string;
  to: string;
  kind: 'start' | 'join';
  before: number;
  after: number;
  at: number;
  sent: boolean;
  error: string | null;
}

const toRun = (r: Record<string, unknown>): BalanceRun => ({
  id: Number(r.id),
  serverId: String(r.server_id),
  mode: r.mode as BalanceRun['mode'],
  status: r.status as BalanceRun['status'],
  message: String(r.message),
  armedBy: String(r.armed_by),
  armedByName: (r.armed_by_name as string | null) ?? null,
  armedAt: Number(r.armed_at),
  match: (r.match as string | null) ?? null,
  startedAt: r.started_at == null ? null : Number(r.started_at),
  endedAt: r.ended_at == null ? null : Number(r.ended_at),
  note: (r.note as string | null) ?? null,
});

/** Friends one member may have, and requests they may have waiting on others at once. */
export const MAX_FRIENDS = 100;
export const MAX_PENDING_REQUESTS = 30;

/**
 * How another member stands with you. A request they denied still reads 'outgoing' to you: you
 * aren't told, and can't send it again.
 */
export type Relation = 'none' | 'outgoing' | 'incoming' | 'friends';

export class FriendLimitError extends Error {}

/** Brings the file up to date; snapshots it first (`<file>.pre-v<n>`) when it already holds links. */
function migrate(db: DatabaseSync, file: string, migrations: string[]) {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > migrations.length) {
    throw new Error(`accounts.db is at schema v${version}, newer than this build (v${migrations.length}); refusing to run an older site against it`);
  }
  if (version === migrations.length) return;
  if (version > 0 && file !== ':memory:') db.exec(`VACUUM INTO '${`${file}.pre-v${migrations.length}`.replaceAll("'", "''")}'`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let v = version; v < migrations.length; v++) db.exec(migrations[v]);
    db.exec(`PRAGMA user_version = ${migrations.length}`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function openStore(file: string, migrations: string[] = MIGRATIONS) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  migrate(db, file, migrations);
  const q = {
    byDiscord: db.prepare('SELECT * FROM links WHERE discord_id = ?'),
    bySteam: db.prepare('SELECT * FROM links WHERE steam_id = ?'),
    upsert: db.prepare(`
      INSERT INTO links (discord_id, steam_id, tier, checked_at, linked_at) VALUES (?, ?, NULL, NULL, ?)
      ON CONFLICT (discord_id) DO UPDATE SET
        -- the date only moves when they switch to a different Steam account
        linked_at = CASE WHEN steam_id = excluded.steam_id THEN linked_at ELSE excluded.linked_at END,
        steam_id = excluded.steam_id
    `),
    remove: db.prepare('DELETE FROM links WHERE discord_id = ?'),
    dropFriendships: db.prepare('DELETE FROM friendships WHERE from_discord = ? OR to_discord = ?'),
    setHide: db.prepare('UPDATE links SET hide_presence = ? WHERE discord_id = ?'),
    hiddenSteam: db.prepare('SELECT steam_id FROM links WHERE hide_presence = 1'),
    friendRow: db.prepare('SELECT status FROM friendships WHERE from_discord = ? AND to_discord = ?'),
    friendInsert: db.prepare("INSERT INTO friendships (from_discord, to_discord, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)"),
    friendSet: db.prepare('UPDATE friendships SET status = ?, updated_at = ? WHERE from_discord = ? AND to_discord = ?'),
    friendDelete: db.prepare('DELETE FROM friendships WHERE from_discord = ? AND to_discord = ?'),
    friendsOf: db.prepare(`SELECT CASE WHEN from_discord = ?1 THEN to_discord ELSE from_discord END AS other, updated_at AS since
      FROM friendships WHERE status = 'accepted' AND (from_discord = ?1 OR to_discord = ?1) ORDER BY updated_at`),
    incoming: db.prepare("SELECT from_discord AS other, created_at AS since FROM friendships WHERE to_discord = ? AND status = 'pending' ORDER BY created_at"),
    outgoing: db.prepare("SELECT to_discord AS other, created_at AS since FROM friendships WHERE from_discord = ? AND status IN ('pending', 'denied') ORDER BY created_at"),
    acceptedSince: db.prepare(`SELECT f.to_discord AS other, f.updated_at AS since FROM friendships f JOIN links l ON l.discord_id = f.from_discord
      WHERE f.from_discord = ? AND f.status = 'accepted' AND f.updated_at > COALESCE(l.friends_seen_at, 0) ORDER BY f.updated_at`),
    friendsSeen: db.prepare('UPDATE links SET friends_seen_at = ? WHERE discord_id = ?'),
    // a null name (they left the server) keeps the last one seen
    setTier: db.prepare('UPDATE links SET tier = ?, checked_at = ?, discord_name = COALESCE(?, discord_name) WHERE discord_id = ?'),
    due: db.prepare('SELECT * FROM links WHERE checked_at IS NULL OR checked_at < ? ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?'),
    tiered: db.prepare('SELECT steam_id, tier, linked_at FROM links WHERE tier IS NOT NULL ORDER BY tier, linked_at, steam_id'),
    recent: db.prepare('SELECT * FROM links ORDER BY linked_at DESC, discord_id LIMIT ? OFFSET ?'),
    all: db.prepare('SELECT * FROM links ORDER BY linked_at, discord_id'),
    steamIds: db.prepare('SELECT steam_id FROM links'),
    announced: db.prepare('SELECT 1 FROM announced_rounds WHERE server_id = ? AND match_id = ?'),
    anyAnnounced: db.prepare('SELECT 1 FROM announced_rounds WHERE server_id = ? LIMIT 1'),
    announce: db.prepare('INSERT OR IGNORE INTO announced_rounds (server_id, match_id, at) VALUES (?, ?, ?)'),
    counts: db.prepare('SELECT tier, count(*) AS n FROM links GROUP BY tier'),
    log: db.prepare('INSERT INTO admin_log (at, admin_discord_id, action, target_discord_id, target_steam_id, admin_name, target_name, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    setStyle: db.prepare('UPDATE links SET name_style = ? WHERE discord_id = ?'),
    setProfile: db.prepare('UPDATE links SET bio = ?, colour = ?, featured = ? WHERE discord_id = ?'),
    clearBio: db.prepare('UPDATE links SET bio = NULL WHERE discord_id = ?'),
    byName: db.prepare("SELECT * FROM links WHERE discord_name LIKE ? ESCAPE '\\' ORDER BY discord_name LIMIT ?"),
    auditLog: db.prepare('SELECT * FROM admin_log ORDER BY at DESC, id DESC LIMIT ?'),
    addAlert: db.prepare('INSERT INTO alerts (discord_id, kind, server_id, threshold, map, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    alertsOf: db.prepare('SELECT * FROM alerts WHERE discord_id = ? ORDER BY id'),
    allAlerts: db.prepare('SELECT * FROM alerts ORDER BY id'),
    removeAlert: db.prepare('DELETE FROM alerts WHERE discord_id = ? AND id = ?'),
    removeAlerts: db.prepare('DELETE FROM alerts WHERE discord_id = ?'),
    alertState: db.prepare('UPDATE alerts SET armed = ?, last_sent = ? WHERE id = ?'),
    alertFailures: db.prepare('UPDATE alerts SET failures = ? WHERE discord_id = ?'),
    armRun: db.prepare(`INSERT INTO balance_runs (server_id, mode, status, message, armed_by, armed_by_name, armed_at)
      VALUES (?, ?, 'armed', ?, ?, ?, ?)`),
    runs: db.prepare('SELECT * FROM balance_runs ORDER BY id DESC LIMIT ?'),
    activeRuns: db.prepare("SELECT * FROM balance_runs WHERE status IN ('armed', 'running') ORDER BY id"),
    startRun: db.prepare("UPDATE balance_runs SET status = 'running', match = ?, started_at = ? WHERE id = ? AND status = 'armed'"),
    endRun: db.prepare("UPDATE balance_runs SET status = ?, ended_at = ?, note = ? WHERE id = ? AND status IN ('armed', 'running')"),
    addMove: db.prepare(`INSERT OR IGNORE INTO balance_moves (run_id, steam_id, name, from_faction, to_faction, kind, before, after, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    moveResult: db.prepare('UPDATE balance_moves SET sent = ?, error = ? WHERE run_id = ? AND steam_id = ?'),
    moves: db.prepare('SELECT * FROM balance_moves WHERE run_id = ? ORDER BY at, rowid'),
    setSide: db.prepare(`INSERT INTO balance_sides (run_id, steam_id, name, faction, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (run_id, steam_id) DO UPDATE SET faction = excluded.faction, at = excluded.at`),
    holdSide: db.prepare('UPDATE balance_sides SET held = held + 1, at = ? WHERE run_id = ? AND steam_id = ?'),
    sides: db.prepare('SELECT * FROM balance_sides WHERE run_id = ? ORDER BY held DESC, name'),
    rotationServer: db.prepare('SELECT * FROM rotation_servers WHERE server_id = ?'),
    rotationServers: db.prepare('SELECT * FROM rotation_servers ORDER BY server_id'),
    rotationSwitch: db.prepare(`INSERT INTO rotation_servers (server_id, enabled, saved, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (server_id) DO UPDATE SET enabled = excluded.enabled, saved = COALESCE(excluded.saved, saved),
        match = NULL, next_key = NULL, later = NULL, written = 0, note = NULL, changed_by = excluded.changed_by, changed_at = excluded.changed_at`),
    rotationPick: db.prepare('UPDATE rotation_servers SET match = ?, next_key = ?, later = ?, written = ?, note = ? WHERE server_id = ?'),
    // written = 0: the job writes the pick again with the new mode, so it starts from the next match.
    rotationMode: db.prepare(`INSERT INTO rotation_servers (server_id, mode) VALUES (?, ?)
      ON CONFLICT (server_id) DO UPDATE SET mode = excluded.mode, written = 0`),
    rotationScores: db.prepare('SELECT entry_key, score FROM rotation_scores WHERE server_id = ?'),
    rotationScore: db.prepare(`INSERT INTO rotation_scores (server_id, entry_key, score) VALUES (?, ?, ?)
      ON CONFLICT (server_id, entry_key) DO UPDATE SET score = score + ?`),
  };
  const one = (r: unknown) => (r ? toLink(r as Row) : null);

  return {
    byDiscord: (discordId: string) => one(q.byDiscord.get(discordId)),
    bySteam: (steamId: string) => one(q.bySteam.get(steamId)),
    /** Links (or re-links) a Discord account to a Steam account. */
    link(discordId: string, steamId: string): Link {
      const holder = one(q.bySteam.get(steamId));
      if (holder && holder.discordId !== discordId) throw new SteamTakenError();
      q.upsert.run(discordId, steamId, now());
      return one(q.byDiscord.get(discordId))!;
    },
    /** Unlinks, and ends their friendships and requests: they belonged to the linked player. */
    unlink(discordId: string) {
      q.remove.run(discordId);
      q.dropFriendships.run(discordId, discordId);
    },
    setHidePresence: (discordId: string, hide: boolean) => void q.setHide.run(hide ? 1 : 0, discordId),
    /** Steam accounts whose members hide where they're playing. */
    presenceHidden: () => new Set((q.hiddenSteam.all() as unknown as { steam_id: string }[]).map((r) => r.steam_id)),
    /** How `other` stands with `me` (Discord ids). */
    relation(me: string, other: string): Relation {
      const out = (q.friendRow.get(me, other) as { status: string } | undefined)?.status;
      const inc = (q.friendRow.get(other, me) as { status: string } | undefined)?.status;
      if (out === 'accepted' || inc === 'accepted') return 'friends';
      if (inc === 'pending') return 'incoming';
      if (out) return 'outgoing';
      return 'none';
    },
    /**
     * `me` asks `other` to be friends. If `other` already asked `me`, that makes them friends. A
     * request `other` denied stays as it is. Throws FriendLimitError past the limits.
     */
    requestFriend(me: string, other: string, at = now()): Relation {
      if (me === other) return 'none';
      const rel = this.relation(me, other);
      if (rel === 'friends' || rel === 'outgoing') return rel;
      if (this.friendsOf(me).length >= MAX_FRIENDS) throw new FriendLimitError(`You can have up to ${MAX_FRIENDS} friends.`);
      if (rel === 'incoming') {
        q.friendSet.run('accepted', at, other, me);
        return 'friends';
      }
      if (this.outgoing(me).length >= MAX_PENDING_REQUESTS) throw new FriendLimitError(`You can have up to ${MAX_PENDING_REQUESTS} requests waiting at once.`);
      // A request of mine they denied long ago, or one I took back: start afresh.
      q.friendDelete.run(me, other);
      q.friendInsert.run(me, other, at, at);
      return 'outgoing';
    },
    /** `me` accepts or denies `other`'s request; false when there was none. */
    answerFriend(me: string, other: string, accept: boolean, at = now()): boolean {
      if ((q.friendRow.get(other, me) as { status: string } | undefined)?.status !== 'pending') return false;
      if (accept && this.friendsOf(me).length >= MAX_FRIENDS) throw new FriendLimitError(`You can have up to ${MAX_FRIENDS} friends.`);
      q.friendSet.run(accept ? 'accepted' : 'denied', at, other, me);
      return true;
    },
    /** Ends a friendship, or takes back `me`'s request. A request `me` denied stays denied. */
    removeFriend(me: string, other: string) {
      q.friendDelete.run(me, other);
      if ((q.friendRow.get(other, me) as { status: string } | undefined)?.status === 'accepted') q.friendDelete.run(other, me);
    },
    friendsOf: (me: string) => q.friendsOf.all(me) as unknown as { other: string; since: number }[],
    incoming: (me: string) => q.incoming.all(me) as unknown as { other: string; since: number }[],
    outgoing: (me: string) => q.outgoing.all(me) as unknown as { other: string; since: number }[],
    /** Requests `me` sent that were accepted since `me` last opened /friends. */
    acceptedSince: (me: string) => q.acceptedSince.all(me) as unknown as { other: string; since: number }[],
    markFriendsSeen: (me: string, at = now()) => void q.friendsSeen.run(at, me),
    setTier: (discordId: string, tier: Tier | null, at = now(), discordName: string | null = null) =>
      void q.setTier.run(tier, at, discordName, discordId),
    /** Links whose roles were last checked before `olderThan` (never-checked first). */
    due: (olderThan: number, limit: number) => (q.due.all(olderThan, limit) as unknown as Row[]).map(toLink),
    /** Every linked Steam account that has a tier: best tier first, then earliest linked. */
    tiered: () =>
      (q.tiered.all() as unknown as { steam_id: string; tier: Tier; linked_at: number }[]).map((r) => ({
        steamId: r.steam_id,
        tier: r.tier,
        linkedAt: r.linked_at,
      })),
    /** Give an account its own name style, or null for its tier's. */
    setNameStyle: (discordId: string, style: string | null) => void q.setStyle.run(style, discordId),
    /** Save a custom profile (already checked by the caller). */
    setProfile: (discordId: string, p: { bio: string | null; colour: string | null; featured: string[] }) =>
      void q.setProfile.run(p.bio, p.colour, JSON.stringify(p.featured), discordId),
    clearBio: (discordId: string) => void q.clearBio.run(discordId),
    /** Round results already posted (or skipped) for a server's match. */
    isAnnounced: (serverId: string, matchId: number) => !!q.announced.get(serverId, matchId),
    /** False until a server's first round is recorded: the first run records without posting. */
    knowsServer: (serverId: string) => !!q.anyAnnounced.get(serverId),
    markAnnounced: (serverId: string, matchId: number, at = now()) => void q.announce.run(serverId, matchId, at),
    /** Every linked Steam account. */
    linkedSteamIds: () => new Set((q.steamIds.all() as unknown as { steam_id: string }[]).map((r) => r.steam_id)),
    /** Newest links first. */
    recent: (limit: number, offset = 0) => (q.recent.all(limit, offset) as unknown as Row[]).map(toLink),
    /** Every link, oldest first. */
    all: () => (q.all.all() as unknown as Row[]).map(toLink),
    /** How many links hold each tier; `none` counts linked accounts with no tier. */
    counts() {
      const out = { total: 0, 1: 0, 2: 0, 3: 0, none: 0 };
      for (const r of q.counts.all() as unknown as { tier: Tier | null; n: number }[]) {
        out.total += r.n;
        if (r.tier) out[r.tier] = r.n;
        else out.none = r.n;
      }
      return out;
    },
    log(e: Omit<AdminLogEntry, 'at'>, at = now()) {
      q.log.run(at, e.adminDiscordId, e.action, e.targetDiscordId, e.targetSteamId, e.adminName, e.targetName, e.detail ?? null);
    },
    /** Newest admin actions first. */
    auditLog: (limit: number) =>
      (
        q.auditLog.all(limit) as unknown as {
          at: number;
          admin_discord_id: string;
          action: AdminAction;
          target_discord_id: string;
          target_steam_id: string | null;
          admin_name: string | null;
          target_name: string | null;
          detail: string | null;
        }[]
      ).map((r) => ({
        at: r.at,
        adminDiscordId: r.admin_discord_id,
        action: r.action,
        targetDiscordId: r.target_discord_id,
        targetSteamId: r.target_steam_id,
        adminName: r.admin_name,
        targetName: r.target_name,
        detail: r.detail ?? null,
      })),
    /** Links whose last-seen Discord name contains `text` (case-insensitive for ASCII). */
    byName: (text: string, limit = 25) =>
      (q.byName.all(`%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, limit) as unknown as Row[]).map(toLink),
    /** Adds an alert; the member's alerts un-pause, since they've just asked again. */
    addAlert(a: Pick<Alert, 'discordId' | 'kind' | 'serverId' | 'threshold' | 'map'>, at = now()): Alert {
      const { lastInsertRowid } = q.addAlert.run(a.discordId, a.kind, a.serverId, a.threshold, a.map, at);
      q.alertFailures.run(0, a.discordId);
      return toAlert(db.prepare('SELECT * FROM alerts WHERE id = ?').get(lastInsertRowid) as unknown as AlertRow);
    },
    alertsOf: (discordId: string) => (q.alertsOf.all(discordId) as unknown as AlertRow[]).map(toAlert),
    allAlerts: () => (q.allAlerts.all() as unknown as AlertRow[]).map(toAlert),
    /** Removes one of the member's alerts, or all of them with no id; how many went. */
    removeAlerts: (discordId: string, id?: number) => Number((id === undefined ? q.removeAlerts.run(discordId) : q.removeAlert.run(discordId, id)).changes),
    setAlertState: (id: number, armed: boolean, lastSent: number | null) => void q.alertState.run(armed ? 1 : 0, lastSent, id),
    /** DMs to the member that failed in a row (0 after one gets through), on all their alerts. */
    setAlertFailures: (discordId: string, failures: number) => void q.alertFailures.run(failures, discordId),

    /** Arms the balancer on a server for its next match; null when one is already armed or running there. */
    armBalance(r: Pick<BalanceRun, 'serverId' | 'mode' | 'message' | 'armedBy' | 'armedByName'>, at = now()): number | null {
      if ((q.activeRuns.all() as Record<string, unknown>[]).some((x) => x.server_id === r.serverId)) return null;
      return Number(q.armRun.run(r.serverId, r.mode, r.message, r.armedBy, r.armedByName, at).lastInsertRowid);
    },
    balanceRuns: (limit = 20) => (q.runs.all(limit) as Record<string, unknown>[]).map(toRun),
    activeBalanceRuns: () => (q.activeRuns.all() as Record<string, unknown>[]).map(toRun),
    startBalanceRun: (id: number, match: string, at = now()) => void q.startRun.run(match, at, id),
    endBalanceRun: (id: number, status: 'done' | 'cancelled', note: string | null, at = now()) => Number(q.endRun.run(status, at, note, id).changes) > 0,
    /** Records a move; false when the player was already moved in this run (once per player per game). */
    addBalanceMove: (runId: number, m: Omit<BalanceMove, 'at' | 'sent' | 'error'>, at = now()) =>
      Number(q.addMove.run(runId, m.steamId, m.name, m.from, m.to, m.kind, m.before, m.after, at).changes) > 0,
    setBalanceMoveResult: (runId: number, steamId: string, sent: boolean, error: string | null) => void q.moveResult.run(sent ? 1 : 0, error, runId, steamId),
    /** Records the side a player is held to in a run (or changes it). */
    setBalanceSide: (runId: number, steamId: string, name: string, faction: string, at = now()) => void q.setSide.run(runId, steamId, name, faction, at),
    /** Counts one move back to their side. */
    holdBalanceSide: (runId: number, steamId: string, at = now()) => void q.holdSide.run(at, runId, steamId),
    balanceSides: (runId: number): BalanceSide[] =>
      (q.sides.all(runId) as Record<string, unknown>[]).map((r) => ({
        steamId: String(r.steam_id),
        name: String(r.name),
        faction: String(r.faction),
        held: Number(r.held),
        at: Number(r.at),
      })),
    balanceMoves: (runId: number): BalanceMove[] =>
      (q.moves.all(runId) as Record<string, unknown>[]).map((r) => ({
        steamId: String(r.steam_id),
        name: String(r.name),
        from: String(r.from_faction),
        to: String(r.to_faction),
        kind: r.kind as BalanceMove['kind'],
        before: Number(r.before),
        after: Number(r.after),
        at: Number(r.at),
        sent: !!r.sent,
        error: (r.error as string | null) ?? null,
      })),

    rotationServer: (serverId: string) => {
      const r = q.rotationServer.get(serverId) as Record<string, unknown> | undefined;
      return r ? toRotationServer(r) : null;
    },
    rotationServers: () => (q.rotationServers.all() as Record<string, unknown>[]).map(toRotationServer),
    /** Switches the weighted rotation on (keeping `saved`, the rotation to put back later) or off; either starts the pick afresh. */
    setRotationEnabled: (serverId: string, enabled: boolean, saved: string[] | null, by: string, at = now()) =>
      void q.rotationSwitch.run(serverId, enabled ? 1 : 0, saved ? JSON.stringify(saved) : null, by, at),
    setRotationPick: (serverId: string, p: { match: string; nextKey: string | null; later?: string[]; written: boolean; note: string | null }) =>
      void q.rotationPick.run(p.match, p.nextKey, JSON.stringify(p.later ?? []), p.written ? 1 : 0, p.note, serverId),
    setRotationMode: (serverId: string, mode: Mode) => void q.rotationMode.run(serverId, mode),
    /** Stored scores only; an entry never played isn't there (see rotation/pool.ts scoresOf). */
    rotationScores: (serverId: string) =>
      new Map((q.rotationScores.all(serverId) as { entry_key: string; score: number }[]).map((r) => [r.entry_key, r.score])),
    /** Adds `step` to an entry's score, which starts at `start` the first time. */
    addRotationScore: (serverId: string, key: string, start: number, step: number) => void q.rotationScore.run(serverId, key, start + step, step),
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;

const g = globalThis as unknown as { __accountsStore?: Store };

/** The process-wide store in `dataDir`, opened on first use. */
export function store(dataDir: string): Store {
  if (!g.__accountsStore) {
    mkdirSync(dataDir, { recursive: true });
    g.__accountsStore = openStore(join(dataDir, 'accounts.db'));
  }
  return g.__accountsStore;
}
