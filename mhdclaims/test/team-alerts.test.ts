import { describe, expect, it, vi } from 'vitest';
import type { MondayColumnValue } from '../src/adapters/monday/types.js';
import { parsePeople } from '../src/services/claim-fields.js';
import { addClaimItem, makeTestEnv, type OptionalColumn, type TestEnv } from './helpers.js';

// Claimant activity (a claim page message, an email or text reply, an upload)
// alerts the claim's adjuster, else notifyUserIds, and sets the "New reply" flag.

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082',
  'hex',
);

const people = (list: Array<{ id: number | string; kind: string }>): Partial<MondayColumnValue> => ({
  type: 'people',
  text: 'Some names',
  value: JSON.stringify({ personsAndTeams: list, changed_at: '2026-11-23T10:00:00.000Z' }),
});

async function claimFor(columns: OptionalColumn[], adjusters?: Array<{ id: number | string; kind: string }>) {
  const env = makeTestEnv({ columns });
  const item = addClaimItem(env);
  if (adjusters && env.board.columns.adjuster) {
    env.monday.mustItem(item.id).columnValues[env.board.columns.adjuster] = { id: env.board.columns.adjuster, text: null, value: null, ...people(adjusters) } as MondayColumnValue;
  }
  await env.ctx.services.intake.handleItemCreated(item.id);
  return { env, itemId: item.id, claim: env.ctx.repo.getClaim(item.id)! };
}

const notified = (env: TestEnv) => env.monday.notifications.map((n) => `${n.userId}: ${n.text}`);
const flagWrites = (env: TestEnv) =>
  env.monday.callsTo('changeColumnValues').filter(([, , v]) => 'status_reply_flag' in (v as Record<string, unknown>));

describe('the adjuster column', () => {
  it('reads the people (not teams) on it', () => {
    expect(parsePeople({ id: 'p', ...people([{ id: 123, kind: 'person' }, { id: 7, kind: 'team' }, { id: '456', kind: 'person' }, { id: 123, kind: 'person' }]) } as MondayColumnValue)).toEqual([
      '123',
      '456',
    ]);
    expect(parsePeople({ id: 'p', type: 'people', text: 'Ann', value: null })).toEqual([]);
    expect(parsePeople({ id: 'p', type: 'people', text: null, value: '{"personsAndTeams":"nope"}' })).toEqual([]);
    expect(parsePeople(undefined)).toEqual([]);
  });

  it("alerts the claim's adjuster instead of notifyUserIds about a claim page message", async () => {
    const { env, claim } = await claimFor(['adjuster'], [{ id: 777, kind: 'person' }, { id: 9, kind: 'team' }]);
    env.ctx.services.messaging.postFromPortal(claim, 'Here are the photos');
    await env.ctx.jobs.drain();
    expect(notified(env)).toEqual([`777: ${claim.claimNumber}: new message from the claimant`]);
  });

  it('alerts the adjuster about uploads and email replies too, as the board has it at the time', async () => {
    const { env, itemId, claim } = await claimFor(['adjuster'], [{ id: 777, kind: 'person' }]);
    await env.ctx.services.files.addClaimantUpload(claim, { name: 'box.png', mimeType: 'image/png', data: PNG });
    await env.ctx.jobs.drain();
    // Reassigned on the board.
    env.monday.mustItem(itemId).columnValues[env.board.columns.adjuster!] = { id: 'person_adjuster', text: null, value: null, ...people([{ id: 888, kind: 'person' }]) } as MondayColumnValue;
    await env.ctx.services.messaging.handleInbound({
      kind: 'inbound_message',
      contactId: claim.highlevelContactId!,
      channel: 'email',
      subject: `Re: ${claim.claimNumber}`,
      body: 'Receipt attached',
      messageId: 'hl_1',
    });
    await env.ctx.jobs.drain();
    expect(notified(env)).toEqual([`777: ${claim.claimNumber}: new file from the claimant`, `888: ${claim.claimNumber}: new message from the claimant`]);
  });

  it('falls back to notifyUserIds when the column is empty or not configured', async () => {
    for (const columns of [['adjuster'], []] as OptionalColumn[][]) {
      const { env, claim } = await claimFor(columns, []);
      const reads = env.monday.callsTo('getItem').length;
      env.ctx.services.messaging.postFromPortal(claim, 'Hello');
      await env.ctx.jobs.drain();
      expect(notified(env), columns.join()).toEqual([`111: ${claim.claimNumber}: new message from the claimant`, `222: ${claim.claimNumber}: new message from the claimant`]);
      // Without the column, the item isn't read for it.
      if (!columns.length) expect(env.monday.callsTo('getItem')).toHaveLength(reads);
    }
  });
});

describe('the reply flag', () => {
  it('is set to "New reply" once per message, upload or reply', async () => {
    const { env, itemId, claim } = await claimFor(['replyFlag']);
    env.ctx.services.messaging.postFromPortal(claim, 'One');
    await env.ctx.services.files.addClaimantUpload(claim, { name: 'box.png', mimeType: 'image/png', data: PNG });
    await env.ctx.jobs.drain();
    expect(flagWrites(env).map(([board, id, v]) => [board, id, v])).toEqual([
      [env.board.claimsBoardId, itemId, { status_reply_flag: { label: 'New reply' } }],
      [env.board.claimsBoardId, itemId, { status_reply_flag: { label: 'New reply' } }],
    ]);
    expect(env.monday.mustItem(itemId).columnValues.status_reply_flag!.text).toBe('New reply');

    // A job retried for a failed notification doesn't set it again.
    const m = env.ctx.services.messaging.postFromPortal(claim, 'Two');
    env.monday.failNext = 0;
    const notify = env.monday.notifyUser.bind(env.monday);
    let failed = false;
    vi.spyOn(env.monday, 'notifyUser').mockImplementation(async (...args) => {
      if (!failed) {
        failed = true;
        throw new Error('Monday down');
      }
      return notify(...args);
    });
    await expect(env.ctx.services.messaging.deliverPortalMessage(m.id)).rejects.toThrow('Monday down');
    await env.ctx.services.messaging.deliverPortalMessage(m.id);
    expect(flagWrites(env)).toHaveLength(3);
  });

  it('uses the configured label', async () => {
    const env = makeTestEnv({ columns: ['replyFlag'], board: { replyFlagLabel: 'Claimant replied' } });
    const item = addClaimItem(env);
    await env.ctx.services.intake.handleItemCreated(item.id);
    env.ctx.services.messaging.postFromPortal(env.ctx.repo.getClaim(item.id)!, 'Hi');
    await env.ctx.jobs.drain();
    expect(flagWrites(env)[0]![2]).toEqual({ status_reply_flag: { label: 'Claimant replied' } });
  });

  it("never fails the message's delivery when Monday refuses the label, and posts nothing about it", async () => {
    const { env, itemId, claim } = await claimFor(['replyFlag']);
    const warn = vi.spyOn(env.ctx.log, 'warn');
    const change = env.monday.changeColumnValues.bind(env.monday);
    vi.spyOn(env.monday, 'changeColumnValues').mockImplementation(async (boardId, id, values) => {
      if ('status_reply_flag' in values) throw new Error('ColumnValueException: This status label does not exist');
      return change(boardId, id, values);
    });
    const updatesBefore = env.monday.callsTo('createUpdate').length;
    env.ctx.services.messaging.postFromPortal(claim, 'Hello');
    await env.ctx.jobs.drain();
    expect(env.ctx.jobs.list('dead')).toEqual([]);
    expect(env.monday.callsTo('createUpdate').length).toBe(updatesBefore + 1); // the message itself
    expect(env.ctx.repo.listMessages(itemId).find((m) => m.direction === 'from_claimant')!.mondayUpdateId).not.toBeNull();
    expect(notified(env)).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ itemId }), 'team alerts: setting the reply flag failed');
  });

  it('is never written when not configured', async () => {
    const { env, claim } = await claimFor([]);
    const writes = env.monday.callsTo('changeColumnValues').length;
    env.ctx.services.messaging.postFromPortal(claim, 'Hello');
    await env.ctx.jobs.drain();
    expect(env.monday.callsTo('changeColumnValues')).toHaveLength(writes);
  });

  it('is not set by a STATUS text, which is not a reply', async () => {
    const { env, claim } = await claimFor(['replyFlag']);
    await env.ctx.services.messaging.handleInbound({
      kind: 'inbound_message',
      contactId: claim.highlevelContactId!,
      channel: 'sms',
      subject: null,
      body: 'STATUS',
      messageId: 'hl_status',
    });
    await env.ctx.jobs.drain();
    expect(flagWrites(env)).toEqual([]);
  });
});
