import type { Metadata } from 'next';
import { LocalTime } from '@/components/local-time';
import { accounts } from '@/lib/server/accounts';
import { accountsEnv } from '@/lib/server/accounts/env';
import { entryOf } from '@/lib/server/rotation/pool';
import Link from 'next/link';
import { withParams } from '@/lib/url';
import { notFound, permanentRedirect } from 'next/navigation';
import { AreaChart, BusyTimes } from '@/components/charts';
import { AutoRefresh, CopyButton } from '@/components/client';
import { FactionScores, KillList, MapBackdrop, MapRotation, MapWinBars } from '@/components/game';
import { PlayerLink } from '@/components/player';
import {
  Badge,
  Container,
  Empty,
  FactionTag,
  PageHeader,
  Panel,
  PanelLink,
  RankCell,
  Segmented,
  Stat,
  StatGrid,
  StatusDot,
} from '@/components/ui';
import { ago, clock, compact, duration, int, kd, money } from '@/lib/format';
import { factionColor, lightingName, mapArt, mapName, REGION_NAMES, ROTATION, roundEta, rotationStarts, rotationView, typicalRound } from '@/lib/game';
import { Section, safe } from '@/components/section';
import { getServer, leaderboard, listMatches, liveTags, mapWinRates, population, populationHistory, recentKills, serverTotals } from '@/lib/server/data';
import type { LiveTag } from '@/lib/server/live-tags';
import { liveStrength } from '@/lib/server/trends';
import type { LivePlayer } from '@/lib/server/views';
import { wasPlayed } from '@/lib/server/rounds';

export async function generateMetadata({ params }: PageProps<'/servers/[id]'>): Promise<Metadata> {
  const { id } = await params;
  try {
    const s = await getServer(id);
    if (!s) return { title: 'Server not found' };
    const st = s.data.status;
    const map = st ? mapName(st.map) : null;
    const art = st && map ? mapArt(map, st.lighting) : null;
    const description = st
      ? `${s.data.playerCount}/${st.players.max} playing on ${map} now. Live scoreboard, what's up next, population and recent rounds.`
      : 'Live scoreboard, map rotation, population and recent rounds.';
    return { title: s.data.name, description, openGraph: { title: s.data.name, description, ...(art ? { images: [art] } : {}) } };
  } catch {
    return { title: 'Server' };
  }
}

const nowSec = () => Math.floor(Date.now() / 1000);

/** /notify exists once the site answers Discord's slash commands. */
function alertsOn(): boolean {
  try {
    return !!accountsEnv()?.discordPublicKey;
  } catch {
    return false;
  }
}

const TAGS: Record<LiveTag, { label: string; tone: 'good' | 'lonestar'; title: string }> = {
  new: { label: 'New', tone: 'good', title: 'First session or first 45 minutes on TEG servers' },
  imposter: { label: 'Blue Imposter', tone: 'lonestar', title: 'Mained Valkyra or Manticore in season one' },
  lover: { label: 'Blue Lover', tone: 'lonestar', title: 'Mained Lonestar in season one' },
};

function Scoreboard({
  faction,
  players,
  score,
  tags,
}: {
  faction: string;
  players: LivePlayer[];
  score?: number;
  tags: Record<string, LiveTag[]>;
}) {
  const sorted = [...players].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  return (
    <div className="min-w-0 border border-l-4 border-line" style={{ borderLeftColor: factionColor(faction) }}>
      <div className="flex items-center justify-between border-b border-line px-3 py-2.5">
        <span className="display text-sm">{faction}</span>
        <span className="num text-xs text-muted">
          {players.length} players
          {score != null && (
            <>
              {' '}
              · <span className="font-semibold text-text">{score}</span> pts
            </>
          )}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="table !text-[13px]">
          <thead>
            <tr>
              <th>Player</th>
              <th className="r">K</th>
              <th className="r">D</th>
              <th className="r hidden sm:table-cell">Cash</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((p, i) => (
              <tr key={p.steamId || `hidden-${i}`}>
                <td className="max-w-56">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <PlayerLink steamId={p.steamId} name={p.name} avatar={false} className="max-w-40" />
                    {tags[p.steamId]?.map((t) => (
                      <span key={t} title={TAGS[t].title}>
                        <Badge tone={TAGS[t].tone} className="!px-1 !py-0 !text-[10px]">
                          {TAGS[t].label}
                        </Badge>
                      </span>
                    ))}
                  </div>
                </td>
                <td className="r font-semibold">{p.kills}</td>
                <td className="r text-muted">{p.deaths}</td>
                <td className="r hidden text-muted sm:table-cell">{money(p.cash)}</td>
              </tr>
            ))}
            {!sorted.length && (
              <tr>
                <td colSpan={4} className="py-6 text-center text-muted">
                  Nobody
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default async function ServerPage({ params, searchParams }: PageProps<'/servers/[id]'>) {
  const { id } = await params;
  const sp = await searchParams;
  const loadedServer = await safe(getServer(id));
  if (loadedServer instanceof Error) {
    // Warcon is unreachable and nothing is cached: an outage, not a missing server.
    return (
      <>
        <PageHeader title="Server" />
        <Container className="mt-8">
          <Panel title="Server">
            <Section loaded={loadedServer}>{() => null}</Section>
          </Panel>
        </Container>
      </>
    );
  }
  if (!loadedServer) notFound();
  const server = loadedServer.data;
  // An old link by Warcon id: send it to the short address.
  if (id !== server.slug) permanentRedirect(withParams(`/servers/${server.slug}`, sp, {}));
  const range = sp.range === '7d' ? '7d' : '24h';
  const now = nowSec();
  const [pop, history, totals, matches, top, kills, tags, wins, strength] = await Promise.all([
    safe(population(server.id, range)),
    safe(populationHistory(server.id)),
    safe(serverTotals(server.id)),
    // More than the table shows, for a typical round length.
    safe(listMatches({ serverId: server.id, limit: 20, played: true })),
    safe(leaderboard({ metric: 'kills', period: '7d', serverId: server.id })),
    safe(recentKills({ serverId: server.id, limit: 15 })),
    // Decoration: a failed lookup means no tags, never a broken scoreboard.
    liveTags(server.players).catch(() => ({})),
    safe(mapWinRates(server.id)),
    // Decoration too: no ratings yet, or nobody on, means no strength bar.
    liveStrength(server.id).catch(() => null),
  ]);
  const st = server.status;
  const roundArt = st ? mapArt(mapName(st.map), st.lighting) : null;
  // The server doesn't report match time any more; the round in progress started when its match did.
  const liveRound = server.online && !(matches instanceof Error) ? matches.data.rows.find((m) => m.endedAt == null) : undefined;
  // An empty server's round sits open for hours with nobody scoring: no clock for that.
  const waiting = !!st && server.playerCount === 0 && st.factionScores.every((f) => f.score === 0);
  const elapsed = waiting ? null : (st?.matchSeconds ?? (liveRound ? now - liveRound.startedAt : null));
  const eta = st ? roundEta(st.factionScores.map((f) => f.score), st.scoreTick, st.scoreCap) : null;
  const factions = st?.factionScores.map((f) => f.name) ?? ['Valkyra', 'Lonestar', 'Manticore'];
  const roundLength = matches instanceof Error ? null : typicalRound(matches.data.rows);
  // Until the round ends: the score-based guess, else what a typical round has left. Nobody playing: no guess.
  const untilNext = waiting ? null : (eta ?? (elapsed != null && roundLength ? Math.max(0, roundLength - elapsed) : null));
  const starts = st ? rotationStarts(st.rotation.now, ROTATION.length, untilNext, roundLength) : null;
  // The weighted rotation (staff /admin/rotation) replaces the fixed list with its pick.
  const weighted = accounts()?.store.rotationServer(server.id);
  const upcoming =
    weighted?.enabled && weighted.nextKey
      ? [weighted.nextKey, ...weighted.later].map((k) => entryOf(...(k.split('/') as [string, string]))).filter((e) => e != null)
      : [];

  return (
    <>
      <AutoRefresh seconds={8} />
      <PageHeader
        eyebrow={
          <>
            <Link href="/servers" className="link text-muted">
              Servers
            </Link>
            <span className="text-dim">/</span>
            {REGION_NAMES[server.region] ?? server.region}
          </>
        }
        title={
          <span className="flex items-center gap-4">
            {server.name}
            <StatusDot online={server.online} className="size-3" />
          </span>
        }
        description={
          server.online === null
            ? 'Status unavailable right now'
            : server.online
              ? `Up ${duration(server.startedAt ? now - server.startedAt : 0)} · last polled ${ago(server.updatedAt, now)}`
              : `Offline${server.updatedAt ? ` · last seen ${ago(server.updatedAt, now)}` : ''}`
        }
        actions={
          server.joinCode && (
            <div className="flex flex-col items-start gap-1.5 md:items-end">
              <div className="flex items-center gap-2 rounded-2xl border-[3px] border-edge bg-surface px-3 py-2">
                <span className="eyebrow !text-[0.66rem]">Join code</span>
                <code className="font-mono text-xs text-text">{server.joinCode}</code>
                <CopyButton value={server.joinCode} />
              </div>
              {alertsOn() && (
                <p className="text-xs text-muted">
                  Want a DM when it fills up? Type <code className="font-mono text-text">/notify</code> in the TEG Discord.
                </p>
              )}
            </div>
          )
        }
      />

      <Container className="mt-8 space-y-4">
        <StatGrid className="grid-cols-2 md:grid-cols-4 lg:grid-cols-6">
          <Stat
            label="Players"
            value={
              <>
                {server.online === null ? '—' : server.playerCount}
                <span className="text-lg text-dim">/{st?.players.max ?? '—'}</span>
              </>
            }
            accent
          />
          <Stat label="Map" value={st ? mapName(st.map) : '—'} sub={st ? lightingName(st.lighting) : undefined} />
          <Stat
            label="Match time"
            value={elapsed != null ? clock(elapsed) : '—'}
            sub={waiting ? 'Waiting for players' : eta != null ? `≈ ${eta < 120 ? 'a minute or two' : duration(eta)} left` : 'King of the Hill'}
          />
          <Section loaded={totals}>
            {(t) => (
              <>
                <Stat label="Players · 7d" value={int(t.uniquePlayers)} />
                <Stat label="Matches · 7d" value={int(t.matches)} />
                <Stat label="Kills · 7d" value={compact(t.kills)} />
                <Stat label="Headshots · 7d" value={compact(t.headshots)} />
                <Stat label="Peak · 7d" value={int(t.peak)} />
              </>
            )}
          </Section>
        </StatGrid>

        {weighted?.enabled ? (
          // The fixed list means nothing while the weighted rotation runs; no plan yet is only a few seconds.
          st &&
          upcoming.length > 0 && (
            <Panel title="Map rotation" action="Weighted: least-played maps come up most">
              <MapRotation
                status={st}
                eta={eta}
                upcoming={upcoming}
                previous={matches instanceof Error ? null : (matches.data.rows.find((m) => m.endedAt != null) ?? null)}
                starts={rotationStarts(0, upcoming.length + 1, untilNext, roundLength)}
              />
            </Panel>
          )
        ) : (
          st &&
          rotationView(st) && (
            <Panel
              title="Map rotation"
              action={st.rotation.now != null && st.rotation.now >= 0 ? `Map ${(st.rotation.now % ROTATION.length) + 1} of ${ROTATION.length}` : 'Off rotation'}
            >
              <MapRotation status={st} eta={eta} starts={starts} />
            </Panel>
          )
        )}

        {/* Lead card: the round being played, over its map. */}
        <div className="grid items-start gap-6 lg:grid-cols-[1.4fr_1fr]">
          <Panel title="Current round" className="relative overflow-hidden">
            <div className="pointer-events-none absolute inset-0 text-accent/20">
              {roundArt ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={roundArt} alt="" className="absolute inset-0 h-full w-full object-cover opacity-40" />
              ) : (
                <MapBackdrop map={st?.map} />
              )}
              <div className="absolute inset-0 bg-gradient-to-b from-surface/40 to-surface" />
            </div>
            <div className="relative">
              {st ? (
                <>
                  <div className="mb-5 flex items-end justify-between">
                    <div>
                      <div className="display text-4xl">{mapName(st.map)}</div>
                      {st.scoreCap != null && (
                        <div className="mt-1 text-xs text-muted">First to {st.scoreCap} points</div>
                      )}
                    </div>
                  </div>
                  <FactionScores scores={st.factionScores} cap={st.scoreCap} />
                </>
              ) : (
                <Empty>{server.online === null ? 'Status unavailable right now.' : 'Server is offline.'}</Empty>
              )}
            </div>
          </Panel>
          <Panel
            title="Population"
            action={
              <Segmented
                label="Range"
                active={range}
                items={(['24h', '7d'] as const).map((r) => ({ key: r, label: r, href: `?range=${r}` }))}
              />
            }
          >
            <Section loaded={pop}>
              {(points) => (
                <AreaChart
                  points={points.map((p) => ({ t: p.ts, v: p.players }))}
                  capacity={st?.players.max}
                  height={230}
                  unit=" players"
                />
              )}
            </Section>
          </Panel>
        </div>

        <Panel
          title="Live scoreboard"
          action={<span>{server.online === null ? 'Status unavailable' : `${server.playerCount} connected`}</span>}
        >
          {strength && (
            <div className="mb-4">
              <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <Link href="/skill" className="link eyebrow !text-[0.66rem]">
                  Team strength now
                </Link>
                <span className="text-xs text-dim">From the skill ratings of who&rsquo;s on each side, not the score</span>
              </div>
              <div className="flex h-2.5 gap-0.5" role="img" aria-label={strength.map((t) => `${t.faction} ${Math.round(t.chance * 100)}%`).join(', ')}>
                {strength.map((t) => (
                  <span key={t.faction} className="rounded-[2px]" style={{ width: `${t.chance * 100}%`, background: factionColor(t.faction) }} />
                ))}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-0.5 text-xs text-muted">
                {strength.map((t) => (
                  <span key={t.faction} className="flex items-center gap-1.5">
                    <span className="inline-block size-2" style={{ background: factionColor(t.faction) }} />
                    {t.faction}
                    <span className="num font-semibold text-text">{Math.round(t.chance * 100)}%</span>
                    {t.avg != null && <span className="num text-dim">· avg {t.avg}</span>}
                  </span>
                ))}
              </div>
            </div>
          )}
          {server.players.length ? (
            <div className="grid gap-3 lg:grid-cols-3">
              {factions.map((f) => (
                <Scoreboard
                  key={f}
                  faction={f}
                  players={server.players.filter((p) => p.faction === f)}
                  score={st?.factionScores.find((x) => x.name === f)?.score}
                  tags={tags}
                />
              ))}
            </div>
          ) : server.playerCount ? (
            <Empty>This server reports a player count but not a scoreboard.</Empty>
          ) : (
            <Empty>No one is playing right now.</Empty>
          )}
        </Panel>

        <div className="grid gap-4 lg:grid-cols-3">
          <Panel title="Busiest times" action="Average players · last 30 days" className="lg:col-span-2">
            <Section loaded={history}>
              {(h) => <BusyTimes month={h.month} week={h.week} />}
            </Section>
          </Panel>
          <Panel title="Wins by map" action="Season 3 · rounds of 8+ players">
            <Section loaded={wins}>
              {(maps) => (maps.length ? <MapWinBars maps={maps} /> : <Empty>No finished rounds this season yet.</Empty>)}
            </Section>
          </Panel>
        </div>

        <div className="grid gap-4 lg:grid-cols-5">
          <Panel
            title="Recent rounds"
            className="lg:col-span-3"
            flush
            action={<PanelLink href={`/matches?server=${server.id}`}>All rounds</PanelLink>}
          >
            <Section loaded={matches}>
              {({ rows }) => (
                <div className="overflow-x-auto">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Map</th>
                        <th className="hidden sm:table-cell">Started</th>
                        <th className="r">Length</th>
                        <th className="r">Peak</th>
                        <th>Winner</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.filter((m) => m.endedAt == null || wasPlayed(m)).slice(0, 8).map((m) => (
                        <tr key={m.id}>
                          <td>
                            <Link prefetch={false} href={`/matches/${m.serverId}/${m.id}`} className="link font-medium">
                              {mapName(m.map)}
                            </Link>
                            {!m.endedAt && (
                              <span className="ml-2">
                                <Badge tone="good">Live</Badge>
                              </span>
                            )}
                          </td>
                          <td className="hidden text-muted sm:table-cell"><LocalTime ts={m.startedAt} /></td>
                          <td className="r">{duration(m.playedSeconds ?? (m.endedAt ?? now) - m.startedAt)}</td>
                          <td className="r">{m.peakPlayers}</td>
                          <td className="whitespace-normal">
                            {m.endedAt ? <FactionTag name={m.winner} /> : <span className="text-dim">In progress</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>
          </Panel>
          <Panel
            title="Top players · 7d"
            className="lg:col-span-2"
            flush
            action={<PanelLink href={`/leaderboards?server=${server.id}`}>Leaderboard</PanelLink>}
          >
            <Section loaded={top}>
              {({ rows }) => (
                <table className="table">
                  <thead>
                    <tr>
                      <th className="w-10">#</th>
                      <th>Player</th>
                      <th className="r">Kills</th>
                      <th className="r">K/D</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, 10).map((r) => (
                      <tr key={r.steamId}>
                        <td>
                          <RankCell rank={r.rank} />
                        </td>
                        <td className="max-w-44">
                          <PlayerLink steamId={r.steamId} name={r.name} avatarUrl={r.avatarUrl} />
                        </td>
                        <td className="r font-semibold">{int(r.kills)}</td>
                        <td className="r text-muted">{kd(r.kills, r.deaths)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          </Panel>
        </div>

        <Panel title="Kill feed" flush action={<PanelLink href={`/feed?server=${server.id}`}>Full feed</PanelLink>}>
          <Section loaded={kills}>
            {(rows) => (rows.length ? <KillList kills={rows} /> : <Empty>No kills recorded yet.</Empty>)}
          </Section>
        </Panel>
      </Container>
    </>
  );
}
