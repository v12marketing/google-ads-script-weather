import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEMO_DOCUMENT_ID_RE, DemoHighLevel } from '../src/adapters/highlevel/demo.js';
import { sendingForClaim } from '../src/adapters/highlevel/send-scope.js';
import { LIVE_HOSTS, loadConfig } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import type { NewClaim } from '../src/db/repo.js';
import { JOB } from '../src/services/contracts.js';
import { hashPassword } from '../src/web/admin-auth.js';
import { buildApp } from '../src/web/app.js';
import { DEMO_BANNER_TEXT } from '../src/web/layout.js';
import { DEVICE_COOKIE } from '../src/web/routes/portal.js';
import { addClaimItem, makeDemoEnv, makeTestEnv, type DemoTestEnv, type TestEnv } from './helpers.js';

// Demo mode (DEMO_MODE=true): the test site, where HighLevel is replaced by a
// stand-in that sends nothing and keeps everything for the claim page and /admin.

const PASSWORD = 'correct horse battery staple';
let passwordHash = '';
beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

type AnyEnv = TestEnv | DemoTestEnv;

let nextItem = 9100;
function makeClaim(env: AnyEnv, o: Partial<NewClaim> = {}) {
  const { tokens } = env.ctx.services;
  return env.ctx.repo.createClaim(
    {
      itemId: String(nextItem++),
      claimantName: 'Jane Doe',
      firstName: 'Jane',
      email: 'jane@example.com',
      phone: '+16035550100',
      smsOptIn: true,
      statusKey: 'received',
      statusLabel: 'New',
      amountClaimed: 1250,
      receivedAt: new Date().toISOString(),
      ...o,
    },
    (id, v) => tokens.tokenHash(tokens.portalToken(id, v)),
  ).claim;
}

async function appFor(env: AnyEnv) {
  const app = await buildApp(env.ctx);
  apps.push(app);
  return app;
}

const demoEnv = () => makeDemoEnv({ config: { ADMIN_PASSWORD_HASH: passwordHash } });
const liveEnv = () => makeTestEnv({ config: { ADMIN_PASSWORD_HASH: passwordHash } });

const AUTH = () => ({ authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}` });
const form = (fields: Record<string, string>) => ({
  payload: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
});
const get = (app: FastifyInstance, url: string, cookie?: string) =>
  app.inject({ method: 'GET', url, cookies: cookie ? { [DEVICE_COOKIE]: cookie } : {} });
const post = (app: FastifyInstance, url: string, cookie: string | undefined, fields: Record<string, string>) =>
  app.inject({ method: 'POST', url, cookies: cookie ? { [DEVICE_COOKIE]: cookie } : {}, ...form(fields) });

const csrfFrom = (body: string): string => body.match(/name="_csrf" value="([^"]+)"/)![1]!;
const cookieFrom = (res: { cookies: unknown[] }) => (res.cookies as Array<{ name: string; value: string }>).find((c) => c.name === DEVICE_COOKIE)!.value;
const shownCode = (body: string): string | null => body.match(/Test site: your code is <strong>(\d{6})<\/strong>/)?.[1] ?? null;
const portalPath = (env: AnyEnv, claim: { itemId: string; tokenVersion: number }) => `/c/${env.ctx.services.tokens.portalToken(claim.itemId, claim.tokenVersion)}`;

// Asks for a code and enters the one the test site shows. Returns the trusted cookie.
async function signInWithShownCode(app: FastifyInstance, url: string): Promise<string> {
  const first = await get(app, url);
  const cookie = cookieFrom(first);
  expect((await post(app, `${url}/code`, cookie, { _csrf: csrfFrom(first.body) })).headers.location).toBe(`${url}?code=sent`);
  const step = await get(app, `${url}?code=sent`, cookie);
  const code = shownCode(step.body);
  expect(code).not.toBeNull();
  const ok = await post(app, `${url}/verify`, cookie, { _csrf: csrfFrom(step.body), code: code! });
  expect(ok.headers.location).toBe(`${url}?verified=1`);
  return cookie;
}

const updatesOn = (env: AnyEnv, itemId: string) =>
  [...env.monday.updates.values()].filter((u) => u.itemId === itemId).map((u) => u.textBody.replace(/&#39;/g, "'"));
const jobsOf = (env: AnyEnv, type: string) => (env.ctx.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE type = ?').get(type) as { n: number }).n;

describe('DEMO_MODE setting', () => {
  const env = {
    PUBLIC_BASE_URL: 'https://demo.homedeliveryclaims.com',
    APP_SECRET: 'x'.repeat(40),
    WEBHOOK_SECRET: 'w'.repeat(20),
    MONDAY_API_TOKEN: 't',
    MONDAY_INTEGRATION_USER_ID: '1',
    ADMIN_PASSWORD_HASH: 'scrypt$a$b',
  };
  const highlevel = {
    HIGHLEVEL_API_TOKEN: 't',
    HIGHLEVEL_LOCATION_ID: 'loc',
    HIGHLEVEL_EMAIL_FROM: 'claims@claims.test',
    HIGHLEVEL_SETTLEMENT_TEMPLATE_ID: 'tmpl',
    HIGHLEVEL_USER_ID: 'user',
  };

  it('is off by default and reads "true" or "false" like the other switches', () => {
    expect(loadConfig({ ...env, ...highlevel }).DEMO_MODE).toBe(false);
    expect(loadConfig({ ...env, ...highlevel, DEMO_MODE: 'true' }).DEMO_MODE).toBe(true);
    expect(loadConfig({ ...env, ...highlevel, DEMO_MODE: 'false' }).DEMO_MODE).toBe(false);
    expect(() => loadConfig({ ...env, ...highlevel, DEMO_MODE: 'yes' })).toThrow(/DEMO_MODE/);
  });

  it('refuses to start on the live domain, so the test site can never go live by mistake', () => {
    expect(LIVE_HOSTS).toEqual(['homedeliveryclaims.com', 'www.homedeliveryclaims.com']);
    for (const url of ['https://homedeliveryclaims.com', 'https://www.homedeliveryclaims.com', 'https://HomeDeliveryClaims.com/', 'https://homedeliveryclaims.com.']) {
      expect(() => loadConfig({ ...env, ...highlevel, PUBLIC_BASE_URL: url, DEMO_MODE: 'true' }), url).toThrow(
        /DEMO_MODE: DEMO_MODE=true is for the test site only, and PUBLIC_BASE_URL is the live site/,
      );
      // The live site itself starts as before.
      expect(loadConfig({ ...env, ...highlevel, PUBLIC_BASE_URL: url }).DEMO_MODE).toBe(false);
    }
    expect(loadConfig({ ...env, ...highlevel, DEMO_MODE: 'true' }).PUBLIC_BASE_URL).toBe('https://demo.homedeliveryclaims.com');
  });

  it('lets the HighLevel settings stay empty or placeholders in demo mode only', () => {
    expect(loadConfig({ ...env, DEMO_MODE: 'true' })).toMatchObject({ DEMO_MODE: true, HIGHLEVEL_API_TOKEN: '', HIGHLEVEL_USER_ID: '' });
    const blank = Object.fromEntries(Object.keys(highlevel).map((k) => [k, '']));
    expect(loadConfig({ ...env, ...blank, DEMO_MODE: 'true' }).HIGHLEVEL_LOCATION_ID).toBe('');
    expect(loadConfig({ ...env, ...highlevel, HIGHLEVEL_API_TOKEN: 'not-connected', DEMO_MODE: 'true' }).HIGHLEVEL_API_TOKEN).toBe('not-connected');

    // Off: every one is still required.
    for (const e of [env, { ...env, ...blank }, { ...env, ...blank, DEMO_MODE: 'false' }]) {
      let message = '';
      try {
        loadConfig(e);
      } catch (err) {
        message = (err as Error).message;
      }
      for (const k of Object.keys(highlevel)) expect(message).toContain(`${k}:`);
    }
  });
});

describe('the demo HighLevel stand-in', () => {
  const cfg = { PUBLIC_BASE_URL: 'https://claims.test' };

  it('keeps its contacts in the database, with HighLevel\'s matching rules and ids that survive a restart', async () => {
    const db = openDb(':memory:');
    const first = new DemoHighLevel(db, cfg);
    const k = await first.upsertContact({
      name: 'Jane Doe',
      firstName: 'Jane',
      email: 'Jane@Example.com',
      phone: '(603) 555-0100',
      smsOptIn: true,
      tags: ['hdc-claimant'],
      customFields: { claim_number: 'HDC-000001' },
    });
    expect(k).toEqual({ id: expect.stringMatching(/^demo_contact_[0-9a-f]{12}$/), email: 'Jane@Example.com', phone: '+16035550100' });

    // Another instance over the same database, as after a restart.
    const again = new DemoHighLevel(db, cfg);
    // Matched on the email whatever its case; the email sent replaces the old one.
    const same = { ...k, email: 'jane@example.com' };
    expect(await again.upsertContact({ name: 'Jane Doe', firstName: 'Jane', email: 'jane@example.com', phone: null, smsOptIn: true })).toEqual(same);
    expect(await again.getContact(k.id)).toEqual(same);
    expect(again.contactFields(k.id)).toEqual({ claim_number: 'HDC-000001' });
    expect(await again.getContact('demo_contact_000000000000')).toBeNull();

    // HighLevel's duplicate rule: a match on the phone takes on the new email.
    expect(await again.upsertContact({ name: 'Ann Other', firstName: 'Ann', email: 'ann@example.com', phone: '+16035550100', smsOptIn: false })).toEqual({
      id: k.id,
      email: 'ann@example.com',
      phone: '+16035550100',
    });
    await again.updateContact(k.id, { phone: null });
    expect((await again.getContact(k.id))!.phone).toBeNull();
    await expect(again.upsertContact({ name: 'X', firstName: 'X', email: null, phone: '12', smsOptIn: false })).rejects.toThrow(/no usable email or phone/);
  });

  it('sends nothing: the notifier\'s emails and texts are kept under the claim they were for', async () => {
    const env = makeDemoEnv();
    const item = addClaimItem(env, { email: 'jane@example.com', phone: '+16035550100', smsOptIn: true });
    await env.ctx.services.intake.handleItemCreated(item.id);
    const claim = env.ctx.repo.getClaim(item.id)!;
    const link = env.ctx.services.tokens.portalUrl(claim);

    const kept = env.highlevel.outbox.list({ limit: 10 });
    expect(kept.map((e) => [e.channel, e.itemId, e.contactId, e.toAddress])).toEqual([
      ['sms', item.id, claim.highlevelContactId, '+16035550100'],
      ['email', item.id, claim.highlevelContactId, 'jane@example.com'],
    ]);
    const [sms, email] = kept;
    expect(email!.subject).toContain('HDC-000001');
    expect(email!.body).toContain(link);
    expect(email!.html).toContain(`href="${link}"`);
    expect(sms!.body).toContain(link);
    expect(sms!.subject).toBeNull();

    // A send outside any claim is kept without one.
    await env.highlevel.sendEmail({ contactId: claim.highlevelContactId!, subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' });
    await sendingForClaim('42', () => env.highlevel.sendSms({ contactId: claim.highlevelContactId!, message: 'Hi' }));
    expect(env.highlevel.outbox.list({ limit: 2 }).map((e) => e.itemId)).toEqual(['42', null]);
    await expect(env.highlevel.sendSms({ contactId: 'demo_contact_000000000000', message: 'Hi' })).rejects.toThrow(/not found/);
  });

  it('keeps the settlement document for the test site\'s signing page, and answers for it as HighLevel would', async () => {
    const env = makeDemoEnv();
    const item = addClaimItem(env);
    env.monday.setText(item.id, env.board.columns.settlementAmount, '850', 'numbers');
    await env.ctx.services.intake.handleItemCreated(item.id);
    await env.ctx.services.settlement.sendSettlement(env.ctx.repo.getClaim(item.id)!);

    const claim = env.ctx.repo.getClaim(item.id)!;
    const contactId = claim.highlevelContactId!;
    const { documentId } = env.ctx.repo.getSettlementRefs(item.id);
    expect(documentId).toMatch(DEMO_DOCUMENT_ID_RE);
    const doc = env.highlevel.outbox.document(documentId!)!;
    expect(doc).toMatchObject({ channel: 'document', itemId: item.id, contactId, toAddress: 'jane@example.com', claimNumber: 'HDC-000001', claimantName: 'Jane Doe', amount: 850, status: 'sent' });
    const signUrl = `https://claims.test/demo/sign/${documentId}`;
    expect(doc.body).toContain(signUrl);
    expect(doc.body).not.toContain('850'); // amounts stay out of emails
    expect(env.highlevel.contactFields(contactId)).toMatchObject({ claim_number: 'HDC-000001', settlement_amount: '$850.00' });
    expect(updatesOn(env, item.id)).toContain('Settlement document sent to the claimant for signature ($850.00).');

    const ref = { documentId, referenceId: null };
    expect(await env.highlevel.verifySignedDocument(ref, contactId)).toMatchObject({ signed: false, reason: 'not_completed', signUrl });
    expect(await env.highlevel.verifySignedDocument(ref, 'demo_contact_000000000000')).toMatchObject({ signed: false, reason: 'wrong_signer' });
    expect(await env.highlevel.findSentDocuments(contactId, claim.settlementSentAt!.slice(0, 10))).toEqual([
      { documentId, referenceId: null, createdAt: doc.createdAt, signUrl },
    ]);
    expect(await env.highlevel.findSentDocuments(contactId, '2000-01-01', [ref])).toEqual([]);

    expect(env.highlevel.outbox.answer(documentId!, 'signed', '203.0.113.9')).toBe(true);
    expect(env.highlevel.outbox.answer(documentId!, 'declined', null)).toBe(false); // answered once only
    expect(await env.highlevel.verifySignedDocument(ref, contactId)).toMatchObject({ signed: true, signerIp: '203.0.113.9', signUrl });
  });
});

describe('the claim page on the test site', () => {
  it('shows the browser that asked its sign-in code on the code step, and only in demo mode', async () => {
    for (const demo of [true, false]) {
      const env = demo ? demoEnv() : liveEnv();
      const app = await appFor(env);
      const claim = makeClaim(env);
      const url = portalPath(env, claim);

      const first = await get(app, url);
      expect(first.body, 'nothing before a code is asked for').not.toContain('your code is');
      const cookie = cookieFrom(first);
      expect((await post(app, `${url}/code`, cookie, { _csrf: csrfFrom(first.body) })).statusCode).toBe(303);
      const step = await get(app, `${url}?code=sent`, cookie);
      expect(step.body).toContain('Enter your code');
      const sent = demo ? (env as DemoTestEnv).highlevel.outbox.list({ limit: 1 })[0]!.body : (env as TestEnv).highlevel.emails.at(-1)!.text;
      const code = sent.match(/^(\d{6})$/m)![1]!;
      if (!demo) {
        expect(shownCode(step.body)).toBeNull();
        expect(step.body).not.toContain('Test site');
        continue;
      }
      expect(shownCode(step.body)).toBe(code);
      expect(step.body).toContain(`Test site: your code is <strong>${code}</strong>`);

      // Another browser with the same link sees no code (it's this browser's).
      const other = await get(app, url);
      expect(shownCode((await get(app, `${url}?code=enter`, cookieFrom(other))).body)).toBeNull();

      // The code shown works, and once used it isn't shown again.
      const ok = await post(app, `${url}/verify`, cookie, { _csrf: csrfFrom(step.body), code });
      expect(ok.headers.location).toBe(`${url}?verified=1`);
      expect(env.ctx.services.auth.demoLoginCode(claim, cookie)).toBeNull();
    }
  });

  it("lists that claim's emails and texts only, newest first, once the browser is verified", async () => {
    const env = demoEnv();
    const app = await appFor(env);
    // The same claimant's two claims share one HighLevel contact.
    const a = makeClaim(env);
    const b = makeClaim(env);
    await env.ctx.services.notifier.notify(a, 'new_message', { message: 'Please send a photo of the box.' });
    await env.ctx.services.notifier.notify(b, 'new_message', { message: 'Your other claim needs a receipt.' });
    expect(env.ctx.repo.getClaim(a.itemId)!.highlevelContactId).toBe(env.ctx.repo.getClaim(b.itemId)!.highlevelContactId);

    const url = portalPath(env, a);
    const before = await get(app, url);
    expect(before.body).not.toContain('Test site: messages sent for this claim');
    expect(before.body).not.toContain('photo of the box');

    const cookie = await signInWithShownCode(app, url);
    const page = (await get(app, url, cookie)).body;
    const section = page.slice(page.indexOf('<h2 id="test-messages-title">Test site: messages sent for this claim</h2>'));
    expect(section.length).toBeLessThan(page.length);
    expect(section).toContain('photo of the box');
    expect(section).not.toContain('needs a receipt');
    // Newest first: the sign-in code email, then the message's text and email.
    const order = ['Your sign-in code for claim HDC-000001', '<strong>Text message</strong> to ***-***-0100', 'New message about your claim HDC-000001'].map((s) =>
      section.indexOf(s),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    // Our own links are clickable, as in the email.
    const link = env.ctx.services.tokens.portalUrl(a);
    expect(section).toContain(`<a href="${link}" rel="noopener noreferrer">${link}</a>`);

    const bPage = (await get(app, portalPath(env, b), await signInWithShownCode(app, portalPath(env, b)))).body;
    expect(bPage).toContain('needs a receipt');
    expect(bPage).not.toContain('photo of the box');

    // Not on the live site.
    const live = liveEnv();
    const liveApp = await appFor(live);
    const liveClaim = makeClaim(live);
    await live.ctx.services.notifier.notify(liveClaim, 'new_message', { message: 'Please send a photo of the box.' });
    const liveUrl = portalPath(live, liveClaim);
    const first = await get(liveApp, liveUrl);
    const liveCookie = cookieFrom(first);
    await post(liveApp, `${liveUrl}/code`, liveCookie, { _csrf: csrfFrom(first.body) });
    const code = live.highlevel.emails.at(-1)!.text.match(/^(\d{6})$/m)![1]!;
    await post(liveApp, `${liveUrl}/verify`, liveCookie, { _csrf: csrfFrom(first.body), code });
    const livePage = (await get(liveApp, liveUrl, liveCookie)).body;
    expect(livePage).toContain('<h1>HDC-000001</h1>');
    expect(livePage).not.toContain('Test site');
  });
});

describe('signing a settlement on the test site', () => {
  // A claim on the board with its settlement document out for signing.
  async function offered(env: DemoTestEnv) {
    const item = addClaimItem(env);
    env.monday.setText(item.id, env.board.columns.settlementAmount, '850', 'numbers');
    await env.ctx.services.intake.handleItemCreated(item.id);
    env.monday.setText(item.id, env.board.columns.status, 'Settlement offered', 'status');
    await env.ctx.services.status.handleStatusChanged(item.id, 'Settlement offered', 'trig-offered');
    const documentId = env.ctx.repo.getSettlementRefs(item.id).documentId!;
    expect(documentId).toMatch(DEMO_DOCUMENT_ID_RE);
    return { item, documentId, signPath: `/demo/sign/${documentId}` };
  }
  const tokenFrom = (body: string) => body.match(/name="_token" value="([^"]+)"/)![1]!;
  const status = (env: DemoTestEnv, itemId: string) => env.monday.mustItem(itemId).columnValues[env.board.columns.status]?.text;

  it('takes the real "signed" path: checked, board moved to Settlement signed, payment form link sent', async () => {
    const env = demoEnv();
    const app = await appFor(env);
    const { item, documentId, signPath } = await offered(env);
    const claim = env.ctx.repo.getClaim(item.id)!;

    // The claim page links the signing page at once (HighLevel's link only comes with the poller).
    const url = portalPath(env, claim);
    const page = (await get(app, url, await signInWithShownCode(app, url))).body;
    expect(page).toMatch(/Your settlement offer<\/h2>\s*<p class="amount">\$850\.00<\/p>/);
    expect(page).toContain(`<a class="btn btn-primary" href="https://claims.test${signPath}"`);

    const doc = await app.inject({ method: 'GET', url: signPath });
    expect(doc.statusCode).toBe(200);
    for (const s of ['Jane Doe', 'HDC-000001', '$850.00', 'Sign (test site)', 'Decline', DEMO_BANNER_TEXT]) expect(doc.body).toContain(s);
    expect(doc.headers['content-security-policy']).toContain("default-src 'self'");

    const signed = await app.inject({ method: 'POST', url: signPath, ...form({ _token: tokenFrom(doc.body), action: 'sign' }) });
    expect(signed.statusCode).toBe(303);
    expect(signed.headers.location).toBe(signPath);
    const queued = env.ctx.jobs.list('pending').filter((j) => j.type === JOB.highlevelDocumentSigned);
    expect(queued.map((j) => [j.type, JSON.parse(j.payload)])).toEqual([
      [JOB.highlevelDocumentSigned, { kind: 'document_signed', contactId: claim.highlevelContactId, documentId, claimNumber: 'HDC-000001' }],
    ]);
    await env.ctx.jobs.drain();

    expect(status(env, item.id)).toBe('Settlement signed');
    expect(env.ctx.repo.getClaim(item.id)!.settlementSignedAt).not.toBeNull();
    expect(updatesOn(env, item.id).some((u) => u.includes('Settlement signed by the claimant') && u.includes('signer IP 127.0.0.1'))).toBe(true);

    // Pressing either button again changes and queues nothing.
    for (const action of ['sign', 'decline']) {
      expect((await app.inject({ method: 'POST', url: signPath, ...form({ _token: tokenFrom(doc.body), action }) })).statusCode).toBe(303);
    }
    expect(jobsOf(env, JOB.highlevelDocumentSigned)).toBe(1);
    expect(jobsOf(env, JOB.highlevelDocumentDeclined)).toBe(0);
    expect(env.highlevel.outbox.document(documentId)!.status).toBe('signed');
    expect((await app.inject({ method: 'GET', url: signPath })).body).toContain('Signed on the test site');

    // Monday reports the label change, and the claimant is sent the payment form link.
    await env.ctx.services.status.handleStatusChanged(item.id, 'Settlement signed', 'trig-signed');
    const email = env.highlevel.outbox.list({ limit: 5 }).find((e) => e.channel === 'email')!;
    expect(email.subject).toBe("Claim HDC-000001: choose how you'd like to be paid");
    expect(email.body).toMatch(/https:\/\/forms\.monday\.com\/forms\/paymentform\?\S+/);
  });

  it('takes the real "declined" path: the team is told and the settlement is closed', async () => {
    const env = demoEnv();
    const app = await appFor(env);
    const { item, documentId, signPath } = await offered(env);
    const doc = await app.inject({ method: 'GET', url: signPath });

    const declined = await app.inject({ method: 'POST', url: signPath, ...form({ _token: tokenFrom(doc.body), action: 'decline' }) });
    expect(declined.statusCode).toBe(303);
    expect(env.highlevel.outbox.document(documentId)!.status).toBe('declined');
    // As with HighLevel's webhook: a document sent moments ago is looked at again shortly.
    await env.ctx.jobs.drain();
    expect(env.ctx.repo.getClaim(item.id)!.settlementSentAt).not.toBeNull();

    vi.setSystemTime(Date.now() + 11 * 60_000);
    await env.ctx.jobs.drain();
    expect(updatesOn(env, item.id).some((u) => u.includes('The claimant declined the settlement document'))).toBe(true);
    expect(env.ctx.repo.getClaim(item.id)).toMatchObject({ settlementSentAt: null, settlementSignedAt: null });
    expect(status(env, item.id)).toBe('Settlement offered');

    // Signing afterwards does nothing.
    await app.inject({ method: 'POST', url: signPath, ...form({ _token: tokenFrom(doc.body), action: 'sign' }) });
    expect(jobsOf(env, JOB.highlevelDocumentSigned)).toBe(0);
    expect((await app.inject({ method: 'GET', url: signPath })).body).toContain('Declined on the test site');
  });

  it('is refused for an unknown document, without the form token, and outside demo mode', async () => {
    const env = demoEnv();
    const app = await appFor(env);
    const { documentId, signPath } = await offered(env);
    const token = tokenFrom((await app.inject({ method: 'GET', url: signPath })).body);

    for (const path of ['/demo/sign/demo_doc_AAAAAAAAAAAAAAAA', '/demo/sign/nope', `/demo/sign/${documentId}x`]) {
      expect((await app.inject({ method: 'GET', url: path })).statusCode, path).toBe(404);
      expect((await app.inject({ method: 'POST', url: path, ...form({ _token: token, action: 'sign' }) })).statusCode, path).toBe(404);
    }
    // No token, or a made-up one.
    const tries: Array<Record<string, string>> = [{ action: 'sign' }, { _token: 'x'.repeat(43), action: 'sign' }];
    for (const fields of tries) {
      const res = await app.inject({ method: 'POST', url: signPath, ...form(fields) });
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain("That form couldn't be verified");
    }
    expect((await app.inject({ method: 'POST', url: signPath, ...form({ _token: token, action: 'maybe' }) })).statusCode).toBe(400);
    expect(env.highlevel.outbox.document(documentId)!.status).toBe('sent');
    expect(jobsOf(env, JOB.highlevelDocumentSigned) + jobsOf(env, JOB.highlevelDocumentDeclined)).toBe(0);

    // The live site has no such page.
    const liveApp = await appFor(liveEnv());
    expect((await liveApp.inject({ method: 'GET', url: signPath })).statusCode).toBe(404);
    expect((await liveApp.inject({ method: 'POST', url: signPath, ...form({ _token: token, action: 'sign' }) })).statusCode).toBe(404);
  });
});

describe('the test-site banner', () => {
  it('is on every page in demo mode (public site, claim page, admin) and on none otherwise', async () => {
    for (const demo of [true, false]) {
      const env = demo ? demoEnv() : liveEnv();
      const app = await appFor(env);
      const url = portalPath(env, makeClaim(env));
      const pages = [
        await get(app, '/'),
        await get(app, '/find-my-claim'),
        await get(app, '/no-such-page'),
        await get(app, url),
        await get(app, '/c/not-a-real-token'),
        await app.inject({ method: 'GET', url: '/admin' }),
        await app.inject({ method: 'GET', url: '/admin', headers: AUTH() }),
      ];
      expect(pages.map((p) => p.statusCode)).toEqual([200, 200, 404, 200, 404, 401, 200]);
      for (const p of pages) {
        if (demo) expect(p.body).toContain(`<p class="demo-banner" role="note">${DEMO_BANNER_TEXT}</p>`);
        else expect(p.body).not.toContain('demo-banner');
      }
    }
    expect(DEMO_BANNER_TEXT).toBe('Test site: no real emails or texts are sent. Use test details only.');
  });
});

describe('the admin Outbox', () => {
  it('needs the admin sign-in', async () => {
    const env = demoEnv();
    const app = await appFor(env);
    const claim = makeClaim(env);
    await env.ctx.services.notifier.notify(claim, 'new_message', { message: 'Please send a photo of the box.' });
    for (const headers of [{}, { authorization: `Basic ${Buffer.from('admin:wrong').toString('base64')}` }]) {
      const res = await app.inject({ method: 'GET', url: '/admin/outbox', headers });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('photo of the box');
    }
  });

  it('lists everything kept, newest first, with codes and links in full, and filters by claim number', async () => {
    const env = demoEnv();
    const app = await appFor(env);
    const a = makeClaim(env);
    const b = makeClaim(env, { email: 'bob@example.com', phone: '+16035550199', claimantName: 'Bob Roe', firstName: 'Bob' });
    await env.ctx.services.auth.sendLoginCode(a, env.ctx.services.auth.newDeviceId());
    const code = env.highlevel.outbox.list({ limit: 1 })[0]!.body.match(/^(\d{6})$/m)![1]!;
    const link = env.ctx.services.tokens.portalUrl(a);
    await env.ctx.services.notifier.notify(a, 'claim_links', { claimList: `${a.claimNumber} — ${link}` });
    await env.ctx.services.notifier.notify(b, 'new_message', { message: 'Bob, please send a receipt.' });

    const all = await app.inject({ method: 'GET', url: '/admin/outbox', headers: AUTH() });
    expect(all.statusCode).toBe(200);
    expect(all.body).toContain('<a href="/admin/outbox" aria-current="page">Outbox</a>');
    expect(all.body).toContain(code);
    expect(all.body).toContain(`<a href="${link}" rel="noopener noreferrer">${link}</a>`);
    expect(all.body).toContain('to jane@example.com');
    expect(all.body).toContain('to +16035550199');
    expect(all.body).toContain('claim <a href="/admin/claims?q=HDC-000001">HDC-000001</a>');
    expect(all.body).toContain('claim <a href="/admin/claims?q=HDC-000002">HDC-000002</a>');
    const at = (s: string) => all.body.indexOf(s);
    expect(at('please send a receipt')).toBeLessThan(at('Your claim links'));
    expect(at('Your claim links')).toBeLessThan(at(`Your sign-in code for claim ${a.claimNumber}`));

    for (const q of ['HDC-000002', 'hdc-2', '2']) {
      const one = await app.inject({ method: 'GET', url: `/admin/outbox?claim=${encodeURIComponent(q)}`, headers: AUTH() });
      expect(one.statusCode, q).toBe(200);
      expect(one.body).toContain('please send a receipt');
      expect(one.body).not.toContain(code);
    }
    const none = await app.inject({ method: 'GET', url: '/admin/outbox?claim=HDC-999999', headers: AUTH() });
    expect(none.statusCode).toBe(404);
    expect(none.body).toContain('No claim found');
  });

  it('pages through older entries', async () => {
    const env = demoEnv();
    const app = await appFor(env);
    const claim = makeClaim(env, { phone: null, smsOptIn: false });
    for (let i = 1; i <= 101; i++) await env.ctx.services.notifier.notify(claim, 'new_message', { message: `Message number ${i}.` });
    const first = await app.inject({ method: 'GET', url: '/admin/outbox', headers: AUTH() });
    expect(first.body).toContain('Message number 101.');
    expect(first.body).not.toContain('Message number 1.');
    const older = first.body.match(/href="(\/admin\/outbox\?before=\d+)">Older/)![1]!;
    const second = await app.inject({ method: 'GET', url: older, headers: AUTH() });
    expect(second.body).toContain('Message number 1.');
    expect(second.body).not.toContain('Message number 2.');
    expect(second.body).not.toContain('>Older<');
  });

  it("doesn't exist outside demo mode", async () => {
    const app = await appFor(liveEnv());
    const res = await app.inject({ method: 'GET', url: '/admin/outbox', headers: AUTH() });
    expect(res.statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/admin', headers: AUTH() })).body).not.toContain('/admin/outbox');
  });
});
