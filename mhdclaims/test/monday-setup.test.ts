import { afterEach, describe, expect, it, vi } from 'vitest';
import { check, wantedHooks } from '../scripts/monday-setup.js';
import { makeTestEnv, type OptionalColumn, type TestEnv } from './helpers.js';

// scripts/monday-setup.ts: the webhooks it registers, and `check` against a
// stand-in for the Monday API.

afterEach(() => {
  vi.restoreAllMocks();
});

const changeHooks = (env: TestEnv) => wantedHooks(env.board).filter((h) => h.event === 'change_specific_column_value').map((h) => h.columnId);

describe('wantedHooks', () => {
  it('subscribes the Claim # column, so a number the team types is adopted', () => {
    expect(changeHooks(makeTestEnv())).toContain('text_claim_number');
  });

  it('subscribes the estimates and No contact columns only when configured', () => {
    const without = changeHooks(makeTestEnv());
    expect(without).not.toContain('file_estimates');
    expect(without).not.toContain('checkbox_no_contact');
    const all = changeHooks(makeTestEnv({ columns: 'all' }));
    expect(all).toContain('file_estimates');
    expect(all).toContain('checkbox_no_contact');
    // Columns only written by the integration are never subscribed.
    for (const id of ['status_reply_flag', 'date_terms_accepted', 'person_adjuster', 'status_client', 'text_source']) expect(all).not.toContain(id);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('check', () => {
  const statusSettings = (labels: string[]) => ({ labels: labels.map((label, i) => ({ id: i, index: i, label, is_deactivated: false })) });

  // The claims board as Monday would describe it for the example config.
  function boardFor(env: TestEnv, o: { types?: Record<string, string>; replyLabels?: string[] } = {}) {
    const c = env.board.columns;
    const types: Record<string, string> = {
      [c.claimNumber]: 'text',
      [c.status]: 'status',
      [c.email]: 'email',
      [c.phone]: 'phone',
      [c.smsOptIn]: 'checkbox',
      [c.amountClaimed!]: 'numbers',
      [c.settlementAmount]: 'numbers',
      [c.dateReceived!]: 'date',
      [c.portalLink!]: 'text',
      [c.intakePhotos!]: 'file',
      [c.claimantUploads]: 'file',
      [c.signedSettlement]: 'file',
      ...Object.fromEntries(env.board.sharedFileColumns.map((id) => [id, 'file'])),
      status_client: 'status',
      dropdown_damage_type: 'dropdown',
      file_estimates: 'file',
      person_adjuster: 'people',
      status_reply_flag: 'status',
      text_source: 'text',
      checkbox_no_contact: 'checkbox',
      date_terms_accepted: 'date',
      ...o.types,
    };
    const settings: Record<string, unknown> = {
      [c.status]: statusSettings([...Object.keys(env.board.statuses), env.board.settlementSignedLabel]),
      status_reply_flag: statusSettings(o.replyLabels ?? ['New reply', 'Done']),
    };
    return {
      id: env.board.claimsBoardId,
      name: 'Claims',
      columns: Object.entries(types).map(([id, type]) => ({ id, title: id, type, settings: settings[id] ?? {} })),
    };
  }

  async function run(env: TestEnv, board: ReturnType<typeof boardFor>) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = {
      query: vi.fn(async (_q: string, vars: Record<string, unknown> = {}, op = '') => {
        if (op === 'me') return { me: { id: env.config.MONDAY_INTEGRATION_USER_ID, name: 'Claims Integration' } };
        if (op === 'users') return { users: (vars.ids as string[]).map((id) => ({ id, name: `User ${id}` })) };
        if (op === 'boards') {
          const pb = env.board.paymentBoard!;
          return {
            boards: [
              board,
              {
                id: pb.boardId,
                name: 'Payments',
                columns: [
                  { id: pb.claimNumberColumn, title: 'Claim', type: 'text', settings: {} },
                  { id: pb.signatureColumn, title: 'Ref', type: 'text', settings: {} },
                  { id: pb.verificationColumn, title: 'Verification', type: 'status', settings: statusSettings([pb.verifiedLabel, pb.mismatchLabel, pb.duplicateLabel]) },
                ],
              },
            ],
          };
        }
        throw new Error(`unexpected query ${op}`);
      }),
    };
    const problems = await check(client as never, env.config, env.board);
    return { problems, out: log.mock.calls.map((c) => String(c[0])).join('\n') };
  }

  it('passes a board with every optional column of the right type, and the reply flag label', async () => {
    const env = makeTestEnv({ columns: 'all' });
    const { problems, out } = await run(env, boardFor(env));
    expect(out).toContain('All checks passed.');
    expect(problems).toBe(0);
    for (const key of ['client', 'damageType', 'estimates', 'adjuster', 'replyFlag', 'source', 'noContact', 'termsAccepted']) {
      expect(out).toMatch(new RegExp(`ok {4}columns\\.${key}: `));
    }
    expect(out).toContain('ok    label "New reply" (replyFlagLabel, set when the claimant writes in)');
  });

  it('fails an optional column of the wrong type, and a missing reply flag label', async () => {
    const env = makeTestEnv({ columns: 'all' });
    const { problems, out } = await run(env, boardFor(env, { types: { file_estimates: 'text', person_adjuster: 'text', checkbox_no_contact: 'text' }, replyLabels: ['Replied'] }));
    expect(problems).toBe(4);
    expect(out).toContain('FAIL  columns.estimates: column "file_estimates" (file_estimates) is type text, expected file');
    expect(out).toContain('FAIL  columns.adjuster: column "person_adjuster" (person_adjuster) is type text, expected people or multiple-person');
    expect(out).toContain('FAIL  columns.noContact');
    expect(out).toContain('FAIL  label "New reply" (replyFlagLabel, set when the claimant writes in) is not on status column "status_reply_flag"');
  });

  it('notes optional columns that are not configured, without failing', async () => {
    const env = makeTestEnv();
    const { problems, out } = await run(env, boardFor(env));
    expect(problems).toBe(0);
    for (const key of ['client', 'damageType', 'estimates', 'adjuster', 'replyFlag', 'source', 'noContact', 'termsAccepted'] as OptionalColumn[]) {
      expect(out).toContain(`note  columns.${key} not configured`);
    }
    expect(out).not.toContain('Reply flag labels');
  });
});
