import { parseBoardConfig, type BoardConfig, type BoardConfigInput } from '../src/board-config.js';
import { testConfig, type AppConfig } from '../src/config.js';
import { buildContext } from '../src/context.js';
import { openDb } from '../src/db/index.js';
import { DemoHighLevel } from '../src/adapters/highlevel/demo.js';
import { FakeHighLevel } from '../src/adapters/highlevel/fake.js';
import { FakeMonday } from '../src/adapters/monday/fake.js';
import { MemoryFileStore } from '../src/services/storage.js';
import type { AppContext } from '../src/services/contracts.js';
import boardExample from '../config/board.example.json' with { type: 'json' };

export const silentLog = { info() {}, warn() {}, error() {} };

// Optional board columns added after launch. The example config lists them, but
// the test board leaves them out unless a test asks for them (`columns`), so
// every other test sees the board as it was set up at launch.
export const OPTIONAL_COLUMNS = ['client', 'damageType', 'estimates', 'adjuster', 'replyFlag', 'source', 'noContact', 'termsAccepted'] as const;
export type OptionalColumn = (typeof OPTIONAL_COLUMNS)[number];
// Their ids in config/board.example.json.
export const EXAMPLE_COLUMNS: Record<OptionalColumn, string> = Object.fromEntries(
  OPTIONAL_COLUMNS.map((k) => [k, (boardExample.columns as Record<string, string>)[k]!]),
) as Record<OptionalColumn, string>;

export interface TestEnv {
  ctx: AppContext;
  monday: FakeMonday;
  highlevel: FakeHighLevel;
  store: MemoryFileStore;
  board: BoardConfig;
  config: AppConfig;
}

type EnvOptions = { config?: Partial<AppConfig>; board?: Partial<BoardConfigInput>; columns?: OptionalColumn[] | 'all' };

function testBoard(opts: EnvOptions): BoardConfig {
  const wanted = new Set<string>(opts.columns === 'all' ? OPTIONAL_COLUMNS : (opts.columns ?? []));
  const example = structuredClone(boardExample) as BoardConfigInput;
  for (const k of OPTIONAL_COLUMNS) if (!wanted.has(k)) delete example.columns[k];
  return parseBoardConfig({ ...example, ...opts.board });
}

export function makeTestEnv(opts: EnvOptions = {}): TestEnv {
  const config = testConfig(opts.config);
  const board = testBoard(opts);
  const monday = new FakeMonday(config.MONDAY_INTEGRATION_USER_ID);
  const highlevel = new FakeHighLevel();
  const store = new MemoryFileStore();
  const ctx = buildContext({ config, board, monday, highlevel, store, log: silentLog, db: openDb(':memory:') });
  return { ctx, monday, highlevel, store, board, config };
}

export type DemoTestEnv = Omit<TestEnv, 'highlevel'> & { highlevel: DemoHighLevel };

// The test site: DEMO_MODE on, and HighLevel replaced by the demo stand-in over
// the app's own database, as src/server.ts wires it.
export function makeDemoEnv(opts: EnvOptions = {}): DemoTestEnv {
  const config = testConfig({ DEMO_MODE: true, ...opts.config });
  const board = testBoard(opts);
  const monday = new FakeMonday(config.MONDAY_INTEGRATION_USER_ID);
  const db = openDb(':memory:');
  const highlevel = new DemoHighLevel(db, config);
  const store = new MemoryFileStore();
  const ctx = buildContext({ config, board, monday, highlevel, store, log: silentLog, db });
  return { ctx, monday, highlevel, store, board, config };
}

// Adds an item shaped like a claim-form submission to the fake claims board.
export function addClaimItem(
  env: Pick<TestEnv, 'board' | 'monday'>,
  o: { name?: string; email?: string; phone?: string; smsOptIn?: boolean; status?: string; amount?: number; source?: string } = {},
) {
  const c = env.board.columns;
  return env.monday.addItem(env.board.claimsBoardId, o.name ?? 'Jane Doe', {
    [c.email]: { type: 'email', text: o.email ?? 'jane@example.com' },
    [c.phone]: { type: 'phone', text: o.phone ?? '+16035550100' },
    [c.smsOptIn]: { type: 'checkbox', text: o.smsOptIn === false ? '' : 'v', value: o.smsOptIn === false ? null : '{"checked":"true"}' },
    [c.status]: { type: 'status', text: o.status ?? 'New' },
    ...(c.amountClaimed ? { [c.amountClaimed]: { type: 'numbers', text: String(o.amount ?? 1250) } } : {}),
    // Where it came from (only with the source column), e.g. the claim form's sourceValue.
    ...(c.source && o.source !== undefined ? { [c.source]: { type: 'text', text: o.source } } : {}),
  });
}
