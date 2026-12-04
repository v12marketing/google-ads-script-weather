import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { JOB } from '../src/services/contracts.js';
import { formatDate } from '../src/services/templates.js';
import { hashPassword } from '../src/web/admin-auth.js';
import { buildApp } from '../src/web/app.js';
import { DEVICE_COOKIE } from '../src/web/routes/portal.js';
import { addClaimItem, makeTestEnv, type TestEnv } from './helpers.js';

// "More info needed" and no reply: a reminder after NO_RESPONSE_REMINDER_DAYS,
// then the claim is closed NO_RESPONSE_CLOSE_DAYS later.

const DAY = 24 * 60 * 60 * 1000;
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082',
  'hex',
);

afterEach(() => {
  vi.useRealTimers();
});

let trigger = 0;
// The team (or the integration) sets a label; Monday's status webhook is handled.
async function setStatus(env: TestEnv, itemId: string, label: string) {
  env.monday.setText(itemId, env.board.columns.status, label, 'status');
  await env.ctx.services.status.handleStatusChanged(itemId, label, `evt-${++trigger}`);
}

// Moves the clock on and runs what has come due, as the worker would.
async function after(env: TestEnv, ms: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
  await env.ctx.jobs.drain();
}

// A claim taken in, then set to "More info needed".
async function waiting(config: Partial<AppConfig> = {}) {
  const env = makeTestEnv({ config });
  const item = addClaimItem(env);
  await env.ctx.services.intake.handleItemCreated(item.id);
  await setStatus(env, item.id, 'More info needed');
  env.highlevel.emails.length = 0;
  env.highlevel.sms.length = 0;
  return { env, itemId: item.id };
}

const subjects = (env: TestEnv) => env.highlevel.emails.map((e) => e.subject);
const updatesOn = (env: TestEnv, itemId: string) =>
  [...env.monday.updates.values()].filter((u) => u.itemId === itemId).map((u) => u.textBody);
const statusOnBoard = (env: TestEnv, itemId: string) => env.monday.mustItem(itemId).columnValues[env.board.columns.status]!.text;

describe('no reply after "more info needed"', () => {
  it('reminds the claimant after 7 days, closes the claim 7 days later, and says why', async () => {
    const { env, itemId } = await waiting();
    const claim = env.ctx.repo.getClaim(itemId)!;
    expect(claim.awaitingSince).not.toBeNull();
    const reminder = env.ctx.jobs.list().find((j) => j.type === JOB.noResponseReminder)!;
    expect(JSON.parse(reminder.payload)).toEqual({ itemId, awaitingSince: claim.awaitingSince });
    expect(Date.parse(reminder.run_at) - Date.parse(claim.awaitingSince!)).toBeGreaterThanOrEqual(7 * DAY - 1000);

    // Not before the 7 days are up.
    await after(env, 6 * DAY);
    expect(env.highlevel.emails).toHaveLength(0);

    await after(env, DAY + 60_000);
    const reminded = env.ctx.repo.getClaim(itemId)!;
    const closeDate = formatDate(new Date(Date.parse(reminded.noResponseRemindedAt!) + 7 * DAY).toISOString());
    expect(subjects(env)).toEqual(['Claim HDC-000001: we still need your reply']);
    const email = env.highlevel.emails[0]!;
    expect(email.text).toContain(`by ${closeDate}`);
    expect(email.text).toContain("If we don't hear from you by then, we'll close your claim.");
    expect(env.highlevel.sms.map((s) => s.message)).toEqual([
      expect.stringMatching(new RegExp(`^Home Delivery Claims: We still need your reply for claim HDC-000001\\. .*by ${closeDate}, or the claim will be closed`)),
    ]);
    expect(env.highlevel.sms[0]!.message).not.toMatch(/\$/);
    expect(updatesOn(env, itemId)).toContain(
      `No reply from the claimant since more information was asked for, so they've been sent a reminder. The claim will be closed automatically on ${closeDate} if they still don't reply. Change the status to stop this.`,
    );
    expect(statusOnBoard(env, itemId)).toBe('More info needed');

    // A week later: closed on the board, with a note for the team.
    await after(env, 7 * DAY);
    expect(statusOnBoard(env, itemId)).toBe('Closed');
    expect(env.ctx.repo.getClaim(itemId)!.closedForNoResponseAt).not.toBeNull();
    expect(updatesOn(env, itemId)).toContain('Closed automatically: no reply from the claimant within 14 days.');
    // Monday's status webhook for that label: the closed-for-no-reply message, not the usual one.
    await env.ctx.services.status.handleStatusChanged(itemId, 'Closed', `evt-${++trigger}`);
    expect(subjects(env)).toEqual(['Claim HDC-000001: we still need your reply', 'Claim HDC-000001 has been closed']);
    const closed = env.highlevel.emails[1]!;
    expect(closed.text).toContain("We've closed your claim HDC-000001 because we didn't receive the information we asked for.");
    expect(closed.text).toContain("If you'd still like us to review it, just reply to this email");
    expect(env.highlevel.sms.at(-1)!.message).toMatch(/^Home Delivery Claims: We've closed claim HDC-000001 because/);
    // The jobs are spent: nothing more happens.
    await after(env, 30 * DAY);
    expect(env.highlevel.emails).toHaveLength(2);
    expect(updatesOn(env, itemId).filter((u) => u.startsWith('Closed automatically'))).toHaveLength(1);
  });

  it('shows the closed-for-no-reply text on the claim page, until the team reopens the claim', async () => {
    const { env, itemId } = await waiting();
    await after(env, 7 * DAY + 60_000);
    await after(env, 7 * DAY);
    await env.ctx.services.status.handleStatusChanged(itemId, 'Closed', `evt-${++trigger}`);

    vi.useRealTimers();
    const app = await buildApp(env.ctx);
    try {
      const claim = env.ctx.repo.getClaim(itemId)!;
      const url = `/c/${env.ctx.services.tokens.portalToken(claim.itemId, claim.tokenVersion)}`;
      const first = await app.inject({ url });
      const cookie = (first.cookies as Array<{ name: string; value: string }>).find((c) => c.name === DEVICE_COOKIE)!.value;
      const csrf = first.body.match(/name="_csrf" value="([^"]+)"/)![1]!;
      const form = (fields: Record<string, string>) => ({
        method: 'POST' as const,
        cookies: { [DEVICE_COOKIE]: cookie },
        payload: new URLSearchParams(fields).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      await app.inject({ url: `${url}/code`, ...form({ _csrf: csrf }) });
      await app.inject({ url: `${url}/verify`, ...form({ _csrf: csrf, code: env.highlevel.emails.at(-1)!.text.match(/^(\d{6})$/m)![1]! }) });
      const page = async () => (await app.inject({ url, cookies: { [DEVICE_COOKIE]: cookie } })).body;
      const nextSteps = (body: string) => /<section class="card next-steps"[\s\S]*?<\/section>/.exec(body)?.[0] ?? '';

      expect(nextSteps(await page())).toContain('We closed this claim because we didn&#39;t receive the information we asked for.');
      // The team reopens it (any other status): the flag goes, and so does the text.
      await setStatus(env, itemId, 'Under review');
      expect(env.ctx.repo.getClaim(itemId)!.closedForNoResponseAt).toBeNull();
      expect(nextSteps(await page())).not.toContain('We closed this claim');
      // Closed again by the team: the usual closed message and text.
      await setStatus(env, itemId, 'Closed');
      expect(env.highlevel.emails.at(-1)!.subject).toBe('Your claim HDC-000001 is now closed');
      expect(nextSteps(await page())).toContain('This claim is closed.');
    } finally {
      await app.close();
    }
  });

  it('stops for a message on the claim page, an upload, or an email reply, but not for STATUS', async () => {
    const replies: Array<[string, (env: TestEnv, itemId: string) => Promise<unknown>]> = [
      ['portal message', async (env, itemId) => env.ctx.services.messaging.postFromPortal(env.ctx.repo.getClaim(itemId)!, 'Here it is')],
      ['upload', (env, itemId) => env.ctx.services.files.addClaimantUpload(env.ctx.repo.getClaim(itemId)!, { name: 'a.png', mimeType: 'image/png', data: PNG })],
      [
        'email reply',
        (env, itemId) =>
          env.ctx.services.messaging.handleInbound({
            kind: 'inbound_message',
            contactId: env.ctx.repo.getClaim(itemId)!.highlevelContactId!,
            channel: 'email',
            subject: 'Re: HDC-000001',
            body: 'Attached',
            messageId: 'hl_r1',
          }),
      ],
    ];
    for (const [what, reply] of replies) {
      const { env, itemId } = await waiting();
      await after(env, 2 * DAY);
      await reply(env, itemId);
      await after(env, 6 * DAY);
      expect(subjects(env).filter((s) => s.includes('we still need your reply')), what).toEqual([]);
      vi.useRealTimers();
    }

    const { env, itemId } = await waiting();
    await env.ctx.services.messaging.handleInbound({
      kind: 'inbound_message',
      contactId: env.ctx.repo.getClaim(itemId)!.highlevelContactId!,
      channel: 'sms',
      subject: null,
      body: 'STATUS',
      messageId: 'hl_status',
    });
    expect(env.ctx.repo.getClaim(itemId)!.lastClaimantActivityAt).toBeNull();
    await after(env, 7 * DAY + 60_000);
    expect(subjects(env)).toEqual(['Claim HDC-000001: we still need your reply']);
  });

  it('does not close a claim whose claimant replied after the reminder', async () => {
    const { env, itemId } = await waiting();
    await after(env, 7 * DAY + 60_000);
    env.ctx.services.messaging.postFromPortal(env.ctx.repo.getClaim(itemId)!, 'Sorry, here it is');
    await after(env, 7 * DAY);
    expect(statusOnBoard(env, itemId)).toBe('More info needed');
    expect(env.ctx.repo.getClaim(itemId)!.closedForNoResponseAt).toBeNull();
    expect(updatesOn(env, itemId).some((u) => u.startsWith('Closed automatically'))).toBe(false);
  });

  it('does nothing once the status has moved on, even to an internal label', async () => {
    for (const label of ['Under review', 'Waiting on carrier']) {
      const { env, itemId } = await waiting();
      await setStatus(env, itemId, label);
      await after(env, 15 * DAY);
      expect(subjects(env), label).toEqual(label === 'Under review' ? ['Your claim HDC-000001 is being reviewed'] : []);
      expect(statusOnBoard(env, itemId)).toBe(label);
      vi.useRealTimers();
    }
  });

  it('does nothing for an earlier "more info needed" after a newer one', async () => {
    const { env, itemId } = await waiting();
    await after(env, 3 * DAY);
    await setStatus(env, itemId, 'Under review');
    await setStatus(env, itemId, 'More info needed');
    env.highlevel.emails.length = 0;
    await after(env, 4 * DAY + 60_000); // the first one's 7 days are up
    expect(subjects(env)).toEqual([]);
    await after(env, 3 * DAY); // the second one's
    expect(subjects(env)).toEqual(['Claim HDC-000001: we still need your reply']);
  });

  it('can be turned off, and needs a closed label to close', async () => {
    const off = await waiting({ NO_RESPONSE_REMINDER_DAYS: 0 });
    expect(off.env.ctx.jobs.list().some((j) => j.type === JOB.noResponseReminder)).toBe(false);
    expect(off.env.ctx.repo.getClaim(off.itemId)!.awaitingSince).toBeNull();
    vi.useRealTimers();

    const env = makeTestEnv({ board: { statuses: { New: 'received', 'More info needed': 'more_info_needed' } } });
    const item = addClaimItem(env);
    await env.ctx.services.intake.handleItemCreated(item.id);
    await setStatus(env, item.id, 'More info needed');
    await after(env, 7 * DAY + 60_000);
    await after(env, 7 * DAY);
    expect(statusOnBoard(env, item.id)).toBe('More info needed');
    expect(updatesOn(env, item.id)).toContain('No reply from the claimant after the reminder, but no board status is set up as "closed", so the claim was left open.');
  });

  it('uses the configured number of days', async () => {
    const { env } = await waiting({ NO_RESPONSE_REMINDER_DAYS: 3, NO_RESPONSE_CLOSE_DAYS: 2 });
    await after(env, 3 * DAY + 60_000);
    expect(subjects(env)).toEqual(['Claim HDC-000001: we still need your reply']);
    const close = env.ctx.jobs.list().find((j) => j.type === JOB.noResponseClose)!;
    expect(Date.parse(close.run_at) - Date.now()).toBeLessThanOrEqual(2 * DAY);
    expect(Date.parse(close.run_at) - Date.now()).toBeGreaterThan(2 * DAY - 60_000);
  });
});

describe('the no-reply messages in the message editor', () => {
  let passwordHash = '';
  beforeAll(async () => {
    passwordHash = await hashPassword('pw-for-tests');
  });

  it('lists both, needs {{closeDate}} in the reminder, and edits the closed text shown on the claim page', async () => {
    const env = makeTestEnv({ config: { ADMIN_PASSWORD_HASH: passwordHash } });
    const app = await buildApp(env.ctx);
    try {
      const auth = { authorization: `Basic ${Buffer.from('admin:pw-for-tests').toString('base64')}` };
      const list = await app.inject({ url: '/admin/templates', headers: auth });
      expect(list.body).toContain('<a href="/admin/templates/no_response_reminder">No reply reminder</a>');
      expect(list.body).toContain('<a href="/admin/templates/closed_no_response">Closed for no reply</a>');
      expect(list.body).toContain('Sent when a claim has waited 7 days on &quot;more info needed&quot; with no reply from the claimant.');

      const csrf = (await import('../src/web/admin-auth.js')).adminCsrfToken(env.config.APP_SECRET, env.config.ADMIN_USER);
      const post = (key: string, fields: Record<string, string>) =>
        app.inject({
          method: 'POST',
          url: `/admin/templates/${key}`,
          payload: new URLSearchParams({ _csrf: csrf, action: 'save', ...fields }).toString(),
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://claims.test', ...auth },
        });
      const noDate = await post('no_response_reminder', { emailSubject: 'Reply please {{claimNumber}}', emailBody: 'Hi {{portalUrl}}', sms: '' });
      expect(noDate.statusCode).toBe(400);
      expect(noDate.body).toContain('The email body must include {{closeDate}}.');

      const page = await app.inject({ url: '/admin/templates/closed_no_response', headers: auth });
      expect(page.body).toContain('Claim page text');
      const saved = await post('closed_no_response', {
        emailSubject: 'Closed {{claimNumber}}',
        emailBody: 'Closed {{claimNumber}} {{portalUrl}}',
        sms: '',
        portalText: 'Closed: nothing came back.',
      });
      expect(saved.statusCode).toBe(303);
      expect(env.ctx.services.templates.get('closed_no_response').portalText).toBe('Closed: nothing came back.');
    } finally {
      await app.close();
    }
  });
});
