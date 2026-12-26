import { beforeEach, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
type Handler = (req: Request) => Promise<Response>;

// A small in-memory stand-in for the tables and the query builder that the Edge Functions use
const h = vi.hoisted(() => ({ db: {} as Record<string, Row[]>, nextId: 100 }));

vi.mock('https://esm.sh/@supabase/supabase-js@2', () => {
  const query = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    let sort: [string, boolean] | null = null;
    let max = Infinity;
    let one = false;
    let run = (rows: Row[]): { data: unknown; error: { message: string } | null } => ({ data: rows.map((r) => ({ ...r })), error: null });
    const all = () => (h.db[table] ??= []);
    const taken = (r: Row, own?: Row) =>
      table === 'policy_deck' && all().some((o) => o !== own && o.room_id === r.room_id && o.pile === r.pile && o.position === r.position);
    const q = {
      select: () => q,
      eq: (c: string, v: unknown) => (tests.push((r) => r[c] === v), q),
      lt: (c: string, v: number) => (tests.push((r) => (r[c] as number) < v), q),
      order: (c: string, o: { ascending: boolean }) => ((sort = [c, o.ascending]), q),
      limit: (n: number) => ((max = n), q),
      single: () => ((one = true), q),
      maybeSingle: () => ((one = true), q),
      insert: (v: Row | Row[]) => {
        run = () => {
          for (const r of [v].flat()) {
            if (taken(r)) return { data: null, error: { message: 'duplicate' } };
            all().push({ id: h.nextId++, ...r });
          }
          return { data: null, error: null };
        };
        return q;
      },
      update: (v: Row) => {
        run = (rows) => {
          for (const r of rows) {
            if (taken({ ...r, ...v }, r)) return { data: null, error: { message: 'duplicate' } };
            Object.assign(r, v);
          }
          return { data: null, error: null };
        };
        return q;
      },
      delete: () => {
        run = (rows) => ((h.db[table] = all().filter((r) => !rows.includes(r))), { data: null, error: null });
        return q;
      },
      then: (done: (v: unknown) => unknown) => {
        let rows = all().filter((r) => tests.every((t) => t(r)));
        if (sort) {
          const [c, up] = sort;
          rows = [...rows].sort((a, b) => ((a[c] as number) - (b[c] as number)) * (up ? 1 : -1));
        }
        const { data, error } = run(rows.slice(0, max));
        return Promise.resolve({ data: one && Array.isArray(data) ? data[0] ?? null : data, error }).then(done);
      },
    };
    return q;
  };
  return {
    createClient: (_url: string, _key: string, options?: { global: { headers: { Authorization: string } } }) => ({
      from: query,
      auth: { getUser: async () => ({ data: { user: { id: options?.global.headers.Authorization.slice(7) } }, error: null }) },
    }),
  };
});

const fns: Record<string, Handler> = {};
let loading = '';
vi.stubGlobal('Deno', { env: { get: () => 'x' }, serve: (f: Handler) => (fns[loading] = f) });
const load = async (name: string) => {
  loading = name;
  await import(`../../supabase/functions/${name}/index.ts`);
};
const call = async (name: string, user: string, body: Row) =>
  (await fns[name](new Request('http://x', { method: 'POST', headers: { Authorization: `Bearer ${user}` }, body: JSON.stringify({ room_id: 1, ...body }) }))).json();

const deck = () => h.db.policy_deck;
const cards = () => deck().map((c) => c.card_type).sort();
const round = () => h.db.rounds[0];

beforeEach(async () => {
  for (const f of ['submit-vote', 'fetch-hand', 'herald-discard', 'enact-policy', 'respond-veto']) if (!fns[f]) await load(f);
  h.db = {
    rooms: [{ id: 1, player_count: 5, status: 'in_progress' }],
    players: ['herald', 'lc', 'c', 'd', 'e'].map((user_id, i) => ({ id: i + 1, room_id: 1, user_id, seat_order: i, is_alive: true })),
    game_state: [{ room_id: 1, current_phase: 'election', current_herald_id: 1, current_lord_commander_id: 2, election_tracker: 0, shadow_edicts_passed: 0, loyalist_edicts_passed: 0 }],
    rounds: [{ id: 1, room_id: 1, round_number: 1, herald_id: 1, herald_hand: null, chancellor_hand: null }],
    policy_deck: ['loyalist', 'shadow', 'shadow', ...Array(5).fill('loyalist'), ...Array(9).fill('shadow')].map((card_type, i) => ({ id: i + 1, room_id: 1, pile: 'draw', position: i, card_type })),
  };
  // submit-vote pauses for seven seconds before it deals
  const pause = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void) => queueMicrotask(f)) as never);
  let last;
  for (const u of ['herald', 'lc', 'c', 'd', 'e']) last = await call('submit-vote', u, { vote: 'ja' });
  pause.mockRestore();
  expect(last).toEqual({ success: true, all_voted: true, passed: true });
});

const nothingInRounds = () => expect([round().herald_hand, round().chancellor_hand]).toEqual([null, null]);

it('gives each hand only to the player who holds it', async () => {
  const before = cards();
  nothingInRounds();
  expect(await call('fetch-hand', 'herald', {})).toEqual({ hand: ['loyalist', 'shadow', 'shadow'], role: 'herald', passed: false });
  expect((await call('fetch-hand', 'lc', {})).hand).toBeNull();
  expect((await call('fetch-hand', 'c', {})).hand).toBeNull();
  expect((await call('enact-policy', 'lc', { card_index: 0 })).error).toBe('No chancellor hand');

  expect((await call('herald-discard', 'herald', { card_index: 1 })).chancellor_hand).toEqual(['loyalist', 'shadow']);
  nothingInRounds();
  expect((await call('herald-discard', 'herald', { card_index: 0 })).error).toBe('No herald hand');
  expect(await call('fetch-hand', 'herald', {})).toEqual({ hand: null, role: '', passed: true });
  expect((await call('fetch-hand', 'lc', {})).hand).toEqual(['loyalist', 'shadow']);
  expect(cards()).toEqual(before);

  expect((await call('enact-policy', 'lc', { card_index: 0 })).enacted).toBe('loyalist');
  nothingInRounds();
  expect(round().enacted_policy).toBe('loyalist');
  expect(deck().filter((c) => c.pile === 'draw')).toHaveLength(14);
  const discards = deck().filter((c) => c.pile === 'discard');
  expect(discards.map((c) => c.position).sort()).toEqual([0, 1]);
  expect(discards.map((c) => c.card_type)).toEqual(['shadow', 'shadow']);
});

it('puts both cards on the discard pile when a veto is accepted', async () => {
  const before = cards();
  await call('herald-discard', 'herald', { card_index: 0 });
  round().veto_requested = true;
  expect((await call('respond-veto', 'herald', { accept: true })).veto_accepted).toBe(true);
  expect(deck().filter((c) => c.pile === 'discard').map((c) => c.position).sort()).toEqual([0, 1, 2]);
  expect(cards()).toEqual(before);
});
