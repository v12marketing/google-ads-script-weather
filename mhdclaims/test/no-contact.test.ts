import { afterEach, describe, expect, it, vi } from 'vitest';
import { JOB } from '../src/services/contracts.js';
import { addClaimItem, makeTestEnv, type OptionalColumn, type TestEnv } from './helpers.js';

// The item's No contact box (columns.noContact): while it is ticked, nothing
// automated reaches the claimant. Each message held back is noted on the item
// once, and none of them is sent later when the box is unticked.

const DAY = 24 * 60 * 60 * 1000;
const COLUMNS: OptionalColumn[] = ['source', 'noContact'];

afterEach(() => {
  vi.useRealTimers();
});

const subjects = (env: TestEnv) => env.highlevel.emails.map((e) => e.subject);
const updatesOn = (env: TestEnv, itemId: string) =>
  [...env.monday.updates.values()].filter((u) => u.itemId === itemId).map((u) => u.textBody);
const statusOnBoard = (env: TestEnv, itemId: string) => env.monday.mustItem(itemId).columnValues[env.board.columns.status]!.text;

async function after(env: TestEnv, ms: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
  await env.ctx.jobs.drain();
}

let trigger = 0;
async function setStatus(env: TestEnv, itemId: string, label: string) {
  env.monday.setText(itemId, env.board.columns.status, label, 'status');
  await env.ctx.services.status.handleStatusChanged(itemId, label, `nc-${++trigger}`);
}

// The team ticks or unticks the box; Monday's column webhook refreshes the claim.
async function tick(env: TestEnv, itemId: string, on: boolean) {
  env.monday.mustItem(itemId).columnValues.checkbox_no_contact = on
    ? { id: 'checkbox_no_contact', type: 'checkbox', text: 'v', value: '{"checked":"true"}' }
    : { id: 'checkbox_no_contact', type: 'checkbox', text: '', value: null };
  await env.ctx.services.intake.refreshClaim(itemId);
}

async function postToClaimant(env: TestEnv, itemId: string, text: string, updateId?: string) {
  const id = updateId ?? env.monday.addTeamUpdate(itemId, text).id;
  await env.ctx.services.messaging.handleMondayUpdate({ kind: 'update_created', boardId: env.board.claimsBoardId, itemId, updateId: id, textBody: text, creatorId: '111', triggerUuid: null });
  return id;
}

// A claim from the claim form, confirmed, then the team ticks No contact.
async function formClaimTicked() {
  const env = makeTestEnv({ columns: COLUMNS });
  const item = addClaimItem(env, { source: 'Claim form' });
  await env.ctx.services.intake.handleItemCreated(item.id);
  expect(subjects(env)).toEqual(["We've received your claim (HDC-000001)"]);
  await tick(env, item.id, true);
  expect(env.ctx.repo.getClaim(item.id)!.noContact).toBe(true);
  env.highlevel.emails.length = 0;
  env.highlevel.sms.length = 0;
  return { env, itemId: item.id };
}

describe('No contact ticked', () => {
  it('holds back status messages, with one note per status event', async () => {
    const { env, itemId } = await formClaimTicked();
    await setStatus(env, itemId, 'Under review');
    await env.ctx.services.status.handleStatusChanged(itemId, 'Under review', `nc-${trigger}`); // redelivered
    expect(env.highlevel.emails).toEqual([]);
    expect(env.highlevel.sms).toEqual([]);
    expect(updatesOn(env, itemId)).toEqual(['Not sent to the claimant: No contact is ticked. Held back: the "Under review" status message.']);
    // The claim page still shows the status.
    expect(env.ctx.repo.getClaim(itemId)!.statusKey).toBe('under_review');
  });

  it('starts no wait for a reply, and an earlier wait stands down: no reminder, no close', async () => {
    const { env, itemId } = await formClaimTicked();
    await setStatus(env, itemId, 'More info needed');
    expect(env.ctx.repo.getClaim(itemId)!.awaitingSince).toBeNull();
    expect(env.ctx.jobs.list().some((j) => j.type === JOB.noResponseReminder)).toBe(false);

    // Ticked after the wait started.
    const env2 = makeTestEnv({ columns: COLUMNS });
    const item = addClaimItem(env2, { source: 'Claim form' });
    await env2.ctx.services.intake.handleItemCreated(item.id);
    await setStatus(env2, item.id, 'More info needed');
    env2.highlevel.emails.length = 0;
    await tick(env2, item.id, true);
    await after(env2, 7 * DAY + 60_000);
    await after(env2, 9 * DAY);
    expect(subjects(env2)).toEqual([]);
    expect(statusOnBoard(env2, item.id)).toBe('More info needed');
    expect(updatesOn(env2, item.id)).toContain(
      "No reply from the claimant since more information was asked for, but No contact is ticked, so they weren't sent a reminder and the claim won't be closed automatically.",
    );
  });

  it('is read from the board by the reminder and the close, in case the claim never cached it', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = addClaimItem(env, { source: 'Claim form' });
    await env.ctx.services.intake.handleItemCreated(item.id);
    await setStatus(env, item.id, 'More info needed');
    env.highlevel.emails.length = 0;
    // Ticked, but the column's webhook never arrived.
    env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: 'v', value: '{"checked":"true"}' };
    await after(env, 7 * DAY + 60_000);
    expect(subjects(env)).toEqual([]);
    expect(env.ctx.repo.getClaim(item.id)!.noContact).toBe(true);
  });

  it('a close already due stands down too', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = addClaimItem(env, { source: 'Claim form' });
    await env.ctx.services.intake.handleItemCreated(item.id);
    await setStatus(env, item.id, 'More info needed');
    await after(env, 7 * DAY + 60_000);
    expect(subjects(env).at(-1)).toBe('Claim HDC-000001: we still need your reply');
    await tick(env, item.id, true);
    await after(env, 9 * DAY);
    expect(statusOnBoard(env, item.id)).toBe('More info needed');
    expect(updatesOn(env, item.id)).toContain('No reply from the claimant after the reminder, but No contact is ticked, so the claim was left open.');
  });

  it('refuses "To claimant:" messages: not sent, not stored, one note; never sent later', async () => {
    const { env, itemId } = await formClaimTicked();
    const updateId = await postToClaimant(env, itemId, 'To claimant: please send a photo of the box');
    expect(env.highlevel.emails).toEqual([]);
    expect(env.ctx.repo.listMessages(itemId).filter((m) => m.direction === 'to_claimant')).toEqual([]);
    const notes = updatesOn(env, itemId).filter((u) => u.startsWith('Not sent'));
    expect(notes).toEqual([
      'Not sent to the claimant: No contact is ticked. Untick it and post the message again to send it. Held back: the message "please send a photo of the box".',
    ]);
    // Unticked, then Monday redelivers the update: still not sent.
    await tick(env, itemId, false);
    await postToClaimant(env, itemId, 'To claimant: please send a photo of the box', updateId);
    expect(env.highlevel.emails).toEqual([]);
    expect(updatesOn(env, itemId).filter((u) => u.startsWith('Not sent'))).toHaveLength(1);
    // A new message goes.
    await postToClaimant(env, itemId, 'To claimant: thanks, all sorted');
    expect(subjects(env)).toEqual(['New message about your claim HDC-000001']);
  });

  it('refuses the settlement document, and its offer message, with a note', async () => {
    const { env, itemId } = await formClaimTicked();
    env.monday.setText(itemId, env.board.columns.settlementAmount, '900', 'numbers');
    await setStatus(env, itemId, 'Settlement offered');
    expect(env.highlevel.settlementRequests).toEqual([]);
    expect(env.highlevel.emails).toEqual([]);
    expect(env.ctx.repo.getClaim(itemId)!.settlementSentAt).toBeNull();
    expect(updatesOn(env, itemId)).toEqual([
      'Not sent to the claimant: No contact is ticked. Held back: the settlement document (and the settlement offer message). Untick No contact and set the status to Settlement offered again to send it.',
    ]);
  });

  it("doesn't answer a STATUS text, and tells the team", async () => {
    const { env, itemId } = await formClaimTicked();
    const claim = env.ctx.repo.getClaim(itemId)!;
    await env.ctx.services.messaging.handleInbound({ kind: 'inbound_message', contactId: claim.highlevelContactId!, channel: 'sms', subject: null, body: 'STATUS', messageId: 'hl_s1' });
    expect(env.highlevel.sms).toEqual([]);
    expect(updatesOn(env, itemId)).toEqual(['Not sent to the claimant: No contact is ticked. Held back: the reply to their STATUS text, which asked for this claim\'s status.']);
    expect(await env.ctx.services.notifier.sendSms(claim, 'hello')).toBe(false);
  });

  it('still sends a sign-in code (asked for on the claim page, by someone with its private link)', async () => {
    const { env, itemId } = await formClaimTicked();
    const auth = env.ctx.services.auth;
    const res = await auth.sendLoginCode(env.ctx.repo.getClaim(itemId)!, auth.newDeviceId());
    expect(res.sent).toBe(true);
    expect(subjects(env)).toEqual(['Your sign-in code for claim HDC-000001']);
  });

  it('sends no backlog when unticked: what was held back stays unsent', async () => {
    const { env, itemId } = await formClaimTicked();
    await setStatus(env, itemId, 'Under review');
    await setStatus(env, itemId, 'Estimate in progress');
    await tick(env, itemId, false);
    await env.ctx.jobs.drain();
    expect(env.highlevel.emails).toEqual([]);
    // The next status after it is unticked goes as usual.
    await setStatus(env, itemId, 'Settlement offered');
    await setStatus(env, itemId, 'Denied');
    expect(subjects(env)).toEqual(['An update on your claim HDC-000001']);
  });

  it('on a form claim ticked from the start: no confirmation, and none later', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = addClaimItem(env, { source: 'Claim form' });
    env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: 'v', value: '{"checked":"true"}' };
    await env.ctx.services.intake.handleItemCreated(item.id);
    expect(env.highlevel.emails).toEqual([]);
    expect(env.highlevel.sms).toEqual([]);
    // Not even a HighLevel contact.
    expect(env.highlevel.contacts.size).toBe(0);
    expect(updatesOn(env, item.id)).toEqual(['Not sent to the claimant: No contact is ticked. Held back: the new claim confirmation.']);
    await tick(env, item.id, false);
    await env.ctx.jobs.drain();
    expect(env.highlevel.emails).toEqual([]);
  });

  it('on a claim the team opened: only the invitation goes out once unticked, not what was held back meanwhile', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = addClaimItem(env, { source: 'Phone' });
    await env.ctx.services.intake.handleItemCreated(item.id);
    await tick(env, item.id, true);
    await after(env, 11 * 60_000);
    await setStatus(env, item.id, 'Under review');
    await postToClaimant(env, item.id, 'To claimant: we called you about this');
    expect(env.highlevel.emails).toEqual([]);
    await tick(env, item.id, false);
    await env.ctx.jobs.drain();
    expect(subjects(env)).toEqual(['Your delivery damage claim HDC-000001']);
  });
});

describe('without a No contact column', () => {
  it('sends as before', async () => {
    const env = makeTestEnv({ columns: ['source'] });
    const item = addClaimItem(env, { source: 'Claim form' });
    // A checkbox the board config doesn't list is never read.
    env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: 'v', value: '{"checked":"true"}' };
    await env.ctx.services.intake.handleItemCreated(item.id);
    await setStatus(env, item.id, 'Under review');
    expect(env.ctx.repo.getClaim(item.id)!.noContact).toBe(false);
    expect(subjects(env)).toEqual(["We've received your claim (HDC-000001)", 'Your claim HDC-000001 is being reviewed']);
  });
});
