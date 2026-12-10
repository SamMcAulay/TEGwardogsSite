import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { LocalTime } from '@/components/local-time';
import { safe } from '@/components/section';
import { Container, Empty, PageHeader, Panel, Stat, StatGrid } from '@/components/ui';
import { int } from '@/lib/format';
import type { Tier } from '@/lib/tiers';
import { TIERS } from '@/lib/tiers';
import { currentAdmin } from '@/lib/server/accounts/admin';
import { visibleServers } from '@/lib/server/data';
import { jobState } from '@/lib/server/jobs';
import { siteEnv } from '@/lib/server/warcon/env';
import { queueReader } from '@/lib/server/warcon/queue-tiers';
import { AdminNav } from '../nav';

// Staff only, like /admin: everyone else gets the ordinary 404.
export const metadata: Metadata = { title: 'Queue tiers', robots: { index: false, follow: false } };

const TIER_LIST: Tier[] = [1, 2, 3];

export default async function QueuePage() {
  const gate = await currentAdmin();
  if (!gate) notFound();
  const members = gate.a.store.all().filter((l) => l.tier !== null);
  const read = queueReader(siteEnv().warconBaseUrl);
  const servers = await visibleServers();
  // What each game server holds right now, read live; an Error when that server did not answer.
  const live = read
    ? await Promise.all(servers.map(async (s) => ({ ...s, tiers: await safe(read(s.id).then((l) => new Map(l.map((e) => [e.steamId, e.tier])))) })))
    : [];
  const job = jobState('queueTiers');
  const want = new Map(members.map((m) => [m.steamId, m.tier]));

  return (
    <>
      <PageHeader
        eyebrow="Staff"
        title="Queue tiers"
        description="Who goes first when a server is full. Reserved slots come before everything, then tier 1, 2 and 3, then everyone else. The site puts every linked member on each server's tiers by their Discord role, every 10 minutes."
      />
      <Container className="mt-8 space-y-4">
        <AdminNav active="queue" />
        {!read && (
          <p role="status" className="border border-bad/40 bg-bad/10 px-4 py-3 text-sm text-bad">
            Not set up: WARCON_QUEUE_TOKEN is missing, so nothing reaches the game servers.
          </p>
        )}

        <StatGrid className="grid-cols-2 sm:grid-cols-4">
          <Stat label="On the tiers" value={int(members.length)} accent />
          {TIER_LIST.map((t) => (
            <Stat key={t} label={`Tier ${t} · ${TIERS[t].label}`} value={int(members.filter((m) => m.tier === t).length)} />
          ))}
        </StatGrid>

        {read && (
          <Panel
            title="On the game servers"
            flush
            action={job ? <>Last sync <LocalTime ts={job.lastRun} />{job.error ? ` · ${job.error}` : ''}</> : 'No sync since the site started'}
          >
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Server</th>
                    {TIER_LIST.map((t) => (
                      <th key={t} className="r">
                        Tier {t}
                      </th>
                    ))}
                    <th className="r">Not linked</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {live.map((s) => {
                    if (s.tiers instanceof Error)
                      return (
                        <tr key={s.id}>
                          <td>{s.name}</td>
                          <td colSpan={5} className="text-bad">
                            Could not read: {s.tiers.message.slice(0, 120)}
                          </td>
                        </tr>
                      );
                    const tiers = s.tiers;
                    const count = (t: number) => [...tiers.values()].filter((x) => x === t).length;
                    const missing = members.filter((m) => tiers.get(m.steamId) !== m.tier).length;
                    const extra = [...tiers.keys()].filter((id) => !want.has(id)).length;
                    return (
                      <tr key={s.id}>
                        <td>{s.name}</td>
                        {TIER_LIST.map((t) => (
                          <td key={t} className="r">
                            {int(count(t))}
                          </td>
                        ))}
                        <td className="r">{int(extra)}</td>
                        <td className={missing || extra ? 'text-muted' : 'text-good'}>
                          {missing || extra ? `${int(missing + extra)} to fix at the next sync` : 'In step'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>
        )}

        {TIER_LIST.map((t) => {
          const list = members.filter((m) => m.tier === t);
          return (
            <Panel key={t} title={`Tier ${t} · ${TIERS[t].label}`} flush action={`${int(list.length)} · ${TIERS[t].who}`}>
              {list.length ? (
                <div className="overflow-x-auto">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Discord</th>
                        <th>SteamID</th>
                        {live.map((s) => (
                          <th key={s.id} className="text-center">
                            {s.name}
                          </th>
                        ))}
                        <th className="r">Linked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((m) => (
                        <tr key={m.discordId}>
                          <td>
                            <Link prefetch={false} href={`/admin?q=${m.discordId}`} className="link">
                              {m.discordName ?? <span className="font-mono text-xs">{m.discordId}</span>}
                            </Link>
                          </td>
                          <td>
                            <Link prefetch={false} href={`/players/${m.steamId}`} className="link font-mono text-xs">
                              {m.steamId}
                            </Link>
                          </td>
                          {live.map((s) => {
                            const at = s.tiers instanceof Error ? undefined : s.tiers.get(m.steamId);
                            return (
                              <td key={s.id} className="text-center">
                                {s.tiers instanceof Error ? (
                                  <span className="text-dim">?</span>
                                ) : at === t ? (
                                  <span className="text-good" aria-label="on this tier">✓</span>
                                ) : (
                                  <span className="text-muted">{at ? `tier ${at}` : 'not yet'}</span>
                                )}
                              </td>
                            );
                          })}
                          <td className="r text-muted">
                            <LocalTime ts={m.linkedAt} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty>Nobody on this tier.</Empty>
              )}
            </Panel>
          );
        })}
        <p className="text-sm text-muted">
          A member&apos;s tier comes from their Discord role and is re-checked every few minutes; it shows on the servers after the next sync.
        </p>
      </Container>
    </>
  );
}
