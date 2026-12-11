import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JOB } from '../src/services/contracts.js';
import { hashPassword } from '../src/web/admin-auth.js';
import { buildApp } from '../src/web/app.js';
import { addClaimItem, makeTestEnv, type OptionalColumn, type TestEnv } from './helpers.js';

// Most claims are opened by the team in Monday, not filed on the claim form.
// Those claimants get an invitation (email only) a few minutes after the item
// is created, instead of the form's confirmation.

afterEach(() => {
  vi.useRealTimers();
});

const COLUMNS: OptionalColumn[] = ['source', 'noContact'];
const updatesOn = (env: TestEnv, itemId: string) =>
  [...env.monday.updates.values()].filter((u) => u.itemId === itemId).map((u) => u.textBody);

// Moves the clock past the invitation delay and runs what is due, as the worker would.
async function later(env: TestEnv, minutes = env.config.INVITE_DELAY_MINUTES + 1) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + minutes * 60_000);
  await env.ctx.jobs.drain();
}

async function teamOpened(env: TestEnv, o: Parameters<typeof addClaimItem>[1] = {}) {
  const item = addClaimItem(env, o);
  await env.ctx.services.intake.handleItemCreated(item.id);
  return item;
}

describe('claims from the claim form', () => {
  it('get the confirmation at once, as before, when Source says so (any case)', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = addClaimItem(env, { source: '  CLAIM form ' });
    await env.ctx.services.intake.handleItemCreated(item.id);
    expect(env.highlevel.emails.map((e) => e.subject)).toEqual(["We've received your claim (HDC-000001)"]);
    expect(env.highlevel.sms).toHaveLength(1);
    expect(env.ctx.jobs.list().some((j) => j.type === JOB.claimInvitation)).toBe(false);
    expect(env.ctx.services.intake.openedByTeam(item.id)).toBe(false);
  });

  it('every new item does, when the board has no Source column', async () => {
    const env = makeTestEnv({ columns: ['noContact'] });
    const item = addClaimItem(env);
    await env.ctx.services.intake.handleItemCreated(item.id);
    expect(env.highlevel.emails).toHaveLength(1);
    expect(env.ctx.services.intake.openedByTeam(item.id)).toBe(false);
  });
});

describe('claims the team opens', () => {
  it('get the invitation by email only, after the delay, with the claim number as it is then', async () => {
    const env = makeTestEnv({ columns: [...COLUMNS, 'client'] });
    const item = await teamOpened(env, { source: 'Phone call' });
    // Numbered and written back, but nobody contacted yet.
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('HDC-000001');
    expect(env.highlevel.emails).toHaveLength(0);
    expect(env.ctx.services.intake.openedByTeam(item.id)).toBe(true);
    const job = env.ctx.jobs.list().find((j) => j.type === JOB.claimInvitation)!;
    expect(JSON.parse(job.payload)).toEqual({ itemId: item.id });
    const delay = Date.parse(job.run_at) - Date.now();
    expect(delay).toBeGreaterThan(9 * 60_000);
    expect(delay).toBeLessThanOrEqual(10 * 60_000);
    // Monday fires a status event for the new item's first label: nothing goes out for it.
    await env.ctx.services.status.handleStatusChanged(item.id, 'New', 'evt-new');
    await env.ctx.jobs.drain();
    expect(env.highlevel.emails).toHaveLength(0);

    // Meanwhile the team types in the retailer's number.
    env.monday.setText(item.id, env.board.columns.claimNumber, 'mhd 4471');
    await later(env);
    expect(env.highlevel.emails).toHaveLength(1);
    const email = env.highlevel.emails[0]!;
    expect(email.subject).toBe('Your delivery damage claim MHD 4471');
    expect(email.text).toContain("We're Home Delivery Claims, and we're handling the damage claim for your recent delivery.");
    expect(email.text).toContain('Claim number: MHD 4471');
    expect(email.text).toContain('or simply reply to this email:\nhttps://claims.test/c/');
    expect(email.text).toContain("please don't forward this email");
    expect(email.html).toContain('>View your claim</a>');
    // They haven't agreed to texts, whatever the box says.
    expect(env.highlevel.sms).toHaveLength(0);
    expect([...env.highlevel.contacts.values()][0]!.customFields.claim_number).toBe('MHD 4471');

    // Sent once.
    await env.ctx.services.intake.refreshClaim(item.id);
    await env.ctx.services.intake.handleInvitationDue(item.id);
    expect(env.highlevel.emails).toHaveLength(1);
  });

  it('are held back while No contact is ticked, and invited once it is unticked', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const app: FastifyInstance = await buildApp(env.ctx);
    try {
      const item = await teamOpened(env);
      env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: 'v', value: '{"checked":"true"}' };
      await later(env);
      expect(env.highlevel.emails).toHaveLength(0);
      expect(updatesOn(env, item.id)).toEqual(["No contact is ticked, so the claimant wasn't contacted: no invitation was sent. Untick it to send the invitation."]);
      await env.ctx.services.intake.refreshClaim(item.id);
      expect(updatesOn(env, item.id)).toHaveLength(1);

      // The team unticks it: Monday's webhook for the column refreshes the claim.
      env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: '', value: null };
      const res = await app.inject({
        method: 'POST',
        url: `/webhooks/monday/${env.config.WEBHOOK_SECRET}`,
        payload: JSON.stringify({
          event: { type: 'update_column_value', boardId: Number(env.board.claimsBoardId), pulseId: Number(item.id), columnId: 'checkbox_no_contact', columnType: 'checkbox', value: {}, triggerUuid: 'nc-1' },
        }),
        headers: { 'content-type': 'application/json' },
      });
      expect(res.json()).toMatchObject({ result: 'queued' });
      await env.ctx.jobs.drain();
      expect(env.highlevel.emails.map((e) => e.subject)).toEqual(['Your delivery damage claim HDC-000001']);
      await env.ctx.services.intake.refreshClaim(item.id);
      expect(env.highlevel.emails).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('wait for an email address, telling the team once', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const c = env.board.columns;
    const item = env.monday.addItem(env.board.claimsBoardId, 'Walk In', { [c.phone]: { type: 'phone', text: '+16035550100' } });
    await env.ctx.services.intake.handleItemCreated(item.id);
    await later(env);
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(env.highlevel.emails).toHaveLength(0);
    expect(env.highlevel.sms).toHaveLength(0);
    expect(updatesOn(env, item.id)).toEqual(["No email on this claim, so the claimant wasn't sent an invitation. Add their email address to send it."]);
    env.monday.setText(item.id, c.email, 'walkin@example.com', 'email');
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(env.highlevel.emails.map((e) => e.subject)).toEqual(['Your delivery damage claim HDC-000001']);
  });

  it("get the form's confirmation instead when the form's Source arrived late", async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = await teamOpened(env);
    env.monday.setText(item.id, env.board.columns.source!, 'Claim form');
    await later(env);
    expect(env.highlevel.emails.map((e) => e.subject)).toEqual(["We've received your claim (HDC-000001)"]);
    expect(env.highlevel.sms).toHaveLength(1);
  });
});

describe('the invitation comes first', () => {
  let trigger = 0;
  async function setStatus(env: TestEnv, itemId: string, label: string) {
    env.monday.setText(itemId, env.board.columns.status, label, 'status');
    await env.ctx.services.status.handleStatusChanged(itemId, label, `inv-${++trigger}`);
  }
  const subjects = (env: TestEnv) => env.highlevel.emails.map((e) => e.subject);

  it('a status set before the invitation is due sends the invitation at once, then the status message', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = await teamOpened(env, { source: 'Phone' });
    await setStatus(env, item.id, 'More info needed');
    expect(subjects(env)).toEqual(['Your delivery damage claim HDC-000001', 'We need a little more information for claim HDC-000001']);
    // The invitation's own job finds it sent.
    await later(env);
    expect(env.highlevel.emails).toHaveLength(2);
  });

  it('so does a "To claimant:" message', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = await teamOpened(env, { source: 'Phone' });
    const u = env.monday.addTeamUpdate(item.id, 'To claimant: please send photos of the damage');
    await env.ctx.services.messaging.handleMondayUpdate({ kind: 'update_created', boardId: env.board.claimsBoardId, itemId: item.id, updateId: u.id, textBody: u.textBody, creatorId: '111', triggerUuid: null });
    expect(subjects(env)).toEqual(['Your delivery damage claim HDC-000001', 'New message about your claim HDC-000001']);
  });

  it('and when it cannot go (no email), neither does the message: the team is told', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const c = env.board.columns;
    const item = env.monday.addItem(env.board.claimsBoardId, 'Walk In', {
      [c.phone]: { type: 'phone', text: '+16035550100' },
      [c.smsOptIn]: { type: 'checkbox', text: 'v', value: '{"checked":"true"}' },
      [c.status]: { type: 'status', text: 'New' },
    });
    await env.ctx.services.intake.handleItemCreated(item.id);
    await setStatus(env, item.id, 'Under review');
    // Not even a text: the invitation, by email, has to come first.
    expect(env.highlevel.emails).toHaveLength(0);
    expect(env.highlevel.sms).toHaveLength(0);
    expect(updatesOn(env, item.id)).toEqual([
      "No email on this claim, so the claimant wasn't sent an invitation. Add their email address to send it.",
      'Not sent to the claimant: their invitation hasn\'t gone out yet (see the note on this item), and it must be the first thing they get from us. Held back: the "Under review" status message. If they should still get it, set the status again once the invitation has gone out.',
    ]);
  });

  it('is not sent to a claim closed, denied or paid before it went out, not even when No contact is unticked', async () => {
    for (const label of ['Closed', 'Denied', 'Payment sent']) {
      const env = makeTestEnv({ columns: COLUMNS });
      const item = await teamOpened(env, { source: 'Phone' });
      env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: 'v', value: '{"checked":"true"}' };
      await later(env);
      await setStatus(env, item.id, label);
      env.monday.mustItem(item.id).columnValues.checkbox_no_contact = { id: 'checkbox_no_contact', type: 'checkbox', text: '', value: null };
      await env.ctx.services.intake.refreshClaim(item.id);
      expect(env.highlevel.emails, label).toHaveLength(0);
      expect(updatesOn(env, item.id), label).toContain(
        `The claim's status is "${label}", so the claimant wasn't sent an invitation (nothing has been sent to them about this claim). If it is reopened, the invitation goes out before anything else.`,
      );
      vi.useRealTimers();
    }
  });

  it('is not sent when it comes due on a closed claim, nor is the closed message; a reopened claim gets it first', async () => {
    const env = makeTestEnv({ columns: COLUMNS });
    const item = await teamOpened(env, { source: 'Phone' });
    await setStatus(env, item.id, 'Closed');
    await later(env);
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(env.highlevel.emails).toHaveLength(0);
    expect(env.ctx.services.intake.invitationPending(item.id)).toBe(true);
    // Reopened: the invitation, then the status message.
    await setStatus(env, item.id, 'Under review');
    expect(subjects(env)).toEqual(['Your delivery damage claim HDC-000001', 'Your claim HDC-000001 is being reviewed']);
  });
});

describe('the invitation in the message editor', () => {
  let passwordHash = '';
  beforeAll(async () => {
    passwordHash = await hashPassword('pw-for-tests');
  });

  it('is listed and editable, email only, with when it is sent', async () => {
    for (const [columns, when] of [
      [COLUMNS, 'Sent instead of the confirmation to the claimant of a claim the team opened on the board, 10 minutes after the item is created.'],
      [[], 'Not used: the board config has no Source column'],
    ] as Array<[OptionalColumn[], string]>) {
      const env = makeTestEnv({ columns, config: { ADMIN_PASSWORD_HASH: passwordHash } });
      const app = await buildApp(env.ctx);
      try {
        const auth = { authorization: `Basic ${Buffer.from('admin:pw-for-tests').toString('base64')}` };
        const list = await app.inject({ url: '/admin/templates', headers: auth });
        expect(list.body).toContain('<a href="/admin/templates/invitation">Invitation (claims the team opens)</a>');
        expect(list.body).toContain(when);
        const page = await app.inject({ url: '/admin/templates/invitation', headers: auth });
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain('This message is only ever sent by email.');
        expect(page.body).toContain('Your delivery damage claim {{claimNumber}}');
        expect(page.body).toContain('{{clientName}}');
      } finally {
        await app.close();
      }
    }
  });
});
