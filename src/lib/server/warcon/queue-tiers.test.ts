import { describe, expect, it } from 'vitest';
import { lastSeenTiers, parseTiers, rawCaller, syncQueueTiers } from './queue-tiers';

const id = (n: number) => `765611980000000${String(n).padStart(2, '0')}`;

/** A fake Warcon raw action over game servers that each hold a tier list. */
function fakeWarcon(servers: Record<string, Map<string, number>>, opts: { failServer?: string } = {}) {
  const calls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const f = (async (url: string, init: RequestInit) => {
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
    const server = /servers\/([^/]+)\/rcon\/raw$/.exec(url)![1];
    const { method, path, body } = JSON.parse(String(init.body));
    calls.push(`${server} ${method} ${path}${body ? ' ' + JSON.stringify(body) : ''}`);
    if (server === opts.failServer) return json({ message: 'offline' }, 502);
    const list = servers[server];
    if (method === 'GET') {
      // as the game: at most 100 a read, from ?offset=
      const q = new URL(path, 'http://x').searchParams;
      const all = [...list].map(([steamId, tier]) => ({ steamId, tier }));
      const offset = Number(q.get('offset') ?? 0);
      return json({ result: { status: 200, body: { queueTiers: all.slice(offset, offset + 100), total: all.length, offset, limit: 100 } } });
    }
    if (path === '/v1/queue-tiers/remove') for (const p of body.playerIds) list.delete(p);
    else for (const p of body.playerIds) list.set(p, body.tier);
    return json({ result: { status: 200, body: 'OK' } });
  }) as typeof fetch;
  return { raw: rawCaller('https://w', 'k', f, 0), calls };
}

describe('syncQueueTiers', () => {
  it('adds the missing, moves changed tiers, removes the unlinked, and leaves the rest alone', async () => {
    const eu = new Map([[id(1), 1], [id(2), 3], [id(9), 2]]);
    const w = fakeWarcon({ eu });
    const want = [{ steamId: id(1), tier: 1 }, { steamId: id(2), tier: 2 }, { steamId: id(3), tier: 3 }];
    const r = await syncQueueTiers(w.raw, ['eu'], want);
    expect(Object.fromEntries(eu)).toEqual({ [id(1)]: 1, [id(2)]: 2, [id(3)]: 3 });
    expect(r).toEqual({ servers: 1, added: 2, removed: 2, failed: 0 });
    // id(1) was already right: never touched
    expect(w.calls.filter((c) => c.includes(id(1)))).toEqual([]);
  });

  it('a failing server does not stop the others', async () => {
    const na = new Map<string, number>();
    const w = fakeWarcon({ eu: new Map(), na }, { failServer: 'eu' });
    const r = await syncQueueTiers(w.raw, ['eu', 'na'], [{ steamId: id(1), tier: 2 }]);
    expect(r).toEqual({ servers: 1, added: 1, removed: 0, failed: 1 });
    expect(na.get(id(1))).toBe(2);
    // the staff page reads what the pass left, without asking the game again
    expect(lastSeenTiers().get('na')?.tiers).toEqual(new Map([[id(1), 2]]));
    expect(lastSeenTiers().get('eu')).toMatchObject({ tiers: null, error: expect.stringContaining('502') });
  });

  it('sends at most 500 ids a request', async () => {
    const eu = new Map<string, number>();
    const w = fakeWarcon({ eu });
    const want = Array.from({ length: 1001 }, (_, i) => ({ steamId: `7656119${String(i).padStart(10, '0')}`, tier: 3 }));
    await syncQueueTiers(w.raw, ['eu'], want);
    expect(eu.size).toBe(1001);
    expect(w.calls.filter((c) => c.includes('POST'))).toHaveLength(3);
    // a second pass reads all 11 pages and finds nothing to change
    const again = await syncQueueTiers(w.raw, ['eu'], want);
    expect(again).toEqual({ servers: 1, added: 0, removed: 0, failed: 0 });
  });
});

describe('rawCaller', () => {
  it('spaces its calls so a key stays under Warcon\'s 30 raw requests a minute', async () => {
    const at: number[] = [];
    const f = (async () => {
      at.push(Date.now());
      return new Response(JSON.stringify({ result: { status: 200, body: {} } }));
    }) as unknown as typeof fetch;
    const raw = rawCaller('https://w', 'k', f, 50);
    await Promise.all([raw('s', 'GET', '/a'), raw('s', 'GET', '/b'), raw('s', 'GET', '/c')]);
    expect(at[2] - at[0]).toBeGreaterThanOrEqual(95);
  });
});

describe('parseTiers', () => {
  it('reads the known shapes and refuses anything else', () => {
    expect(parseTiers([{ SteamId: id(1), Tier: 2 }])).toEqual([{ steamId: id(1), tier: 2 }]);
    expect(parseTiers({ entries: [] })).toEqual([]);
    expect(() => parseTiers({ ok: true })).toThrow(/unknown answer/);
    expect(() => parseTiers('OK')).toThrow(/unknown answer/);
    expect(() => parseTiers({ players: [{ name: 'x' }] })).toThrow(/unknown entry/);
  });
});
