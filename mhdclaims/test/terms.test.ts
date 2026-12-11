import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import type { NewClaim } from '../src/db/repo.js';
import { maskPhone } from '../src/services/auth.js';
import { businessDate } from '../src/services/claim-fields.js';
import { JOB } from '../src/services/contracts.js';
import { buildApp } from '../src/web/app.js';
import { DEVICE_COOKIE } from '../src/web/routes/portal.js';
import { addClaimItem, makeTestEnv, type OptionalColumn } from './helpers.js';

// The first time a claimant opens their claim (once the browser is verified),
// they accept the terms and choose whether to get texts.

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082',
  'hex',
);

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const form = (fields: Record<string, string>) => ({
  payload: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
});
const csrfFrom = (body: string): string => body.match(/name="_csrf" value="([^"]+)"/)![1]!;

async function setup(o: { claim?: Partial<NewClaim>; columns?: OptionalColumn[]; config?: Partial<AppConfig> } = {}) {
  const env = makeTestEnv({ columns: o.columns ?? [], config: { REQUIRE_TERMS_ACCEPTANCE: true, ...o.config } });
  const item = addClaimItem(env, { smsOptIn: o.claim?.smsOptIn ?? true });
  const { tokens } = env.ctx.services;
  const claim = env.ctx.repo.createClaim(
    {
      itemId: item.id,
      claimantName: 'Jane Doe',
      firstName: 'Jane',
      email: 'jane@example.com',
      phone: '+16035550100',
      smsOptIn: true,
      statusKey: 'under_review',
      statusLabel: 'Under review',
      amountClaimed: 1250,
      receivedAt: new Date().toISOString(),
      ...o.claim,
    },
    (id, v) => tokens.tokenHash(tokens.portalToken(id, v)),
  ).claim;
  const app = await buildApp(env.ctx);
  apps.push(app);
  const url = `/c/${tokens.portalToken(claim.itemId, claim.tokenVersion)}`;
  const first = await app.inject({ url });
  const cookie = (first.cookies as Array<{ name: string; value: string }>).find((c) => c.name === DEVICE_COOKIE)!.value;
  const post = (path: string, body: { payload: string | Buffer; headers: Record<string, string> }) =>
    app.inject({ method: 'POST', url: `${url}${path}`, cookies: { [DEVICE_COOKIE]: cookie }, ...body });
  const get = (path = '') => app.inject({ url: `${url}${path}`, cookies: { [DEVICE_COOKIE]: cookie } });
  await post('/code', form({ _csrf: csrfFrom(first.body) }));
  const code = env.highlevel.emails.at(-1)!.text.match(/^(\d{6})$/m)![1]!;
  const verified = await post('/verify', form({ _csrf: csrfFrom(first.body), code }));
  expect(verified.statusCode).toBe(303);
  return { env, app, claim, url, post, get, csrf: csrfFrom(first.body) };
}

describe('terms on the first visit', () => {
  it('shows the terms instead of the claim once the browser is verified', async () => {
    const t = await setup();
    const res = await t.get('?verified=1');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<h1>Before you open your claim</h1>');
    expect(res.body).toContain('this device is verified');
    expect(res.body).toContain('<a href="/terms" target="_blank" rel="noopener">Terms and Conditions</a>');
    expect(res.body).toContain('<a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a>');
    expect(res.body).toMatch(/<input type="checkbox" id="agree" name="agree" value="1" required><span>I agree to the <a[^>]*>Terms and Conditions<\/a> and the <a[^>]*>Privacy Policy<\/a>, and to receive emails about my claim\.<\/span>/);
    // Texts: optional, pre-ticked as the board has it, with the standard disclosure.
    expect(res.body).toContain('<input type="checkbox" id="sms" name="sms" value="1" aria-describedby="sms-hint" checked><span>Text me updates about my claim at <strong>***-***-0100</strong></span>');
    expect(res.body).toContain('Message frequency varies. Message and data rates may apply. Reply STOP to cancel or HELP for help.');
    expect(res.body).toContain(`action="${t.url}/terms"`);
    // Nothing of the claim itself.
    expect(res.body).not.toContain('id="messages"');
    expect(res.body).not.toContain('id="files"');
    expect(res.body).not.toContain('+16035550100');
  });

  it('leaves the texts box unticked for a claimant who has not opted in, and out for a claim without a phone', async () => {
    const unticked = await setup({ claim: { smsOptIn: false } });
    expect((await unticked.get()).body).toContain('aria-describedby="sms-hint"><span>Text me updates');
    const noPhone = await setup({ claim: { phone: null } });
    const body = (await noPhone.get()).body;
    expect(body).toContain('name="agree"');
    expect(body).not.toContain('name="sms"');
  });

  it('blocks messages, uploads and downloads until the terms are accepted', async () => {
    const t = await setup();
    const file = t.env.ctx.repo.addFile({ itemId: t.claim.itemId, source: 'team', columnId: null, mondayAssetId: null, name: 'a.png', mimeType: 'image/png', sizeBytes: PNG.length, storageKey: 'k1' })!;
    t.env.store.files.set('k1', PNG);
    const msg = await t.post('/messages', form({ _csrf: t.csrf, message: 'hello' }));
    expect(msg.statusCode).toBe(403);
    expect(msg.body).toContain('Please accept the terms first');
    const boundary = '----x';
    const up = await t.post('/files', {
      payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${t.csrf}\r\n--${boundary}--\r\n`),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    expect(up.statusCode).toBe(403);
    expect((await t.get(`/files/${file.id}`)).statusCode).toBe(403);
    expect(t.env.ctx.repo.listMessages(t.claim.itemId)).toEqual([]);
  });

  it('needs the box ticked and a valid form', async () => {
    const t = await setup();
    const missing = await t.post('/terms', form({ _csrf: t.csrf, sms: '1' }));
    expect(missing.statusCode).toBe(400);
    expect(missing.body).toContain('Please tick the box to agree');
    expect(missing.body).toContain('aria-invalid="true"');
    const forged = await t.post('/terms', form({ agree: '1' }));
    expect(forged.statusCode).toBe(403);
    expect(t.env.ctx.repo.getClaim(t.claim.itemId)!.termsAcceptedAt).toBeNull();
  });

  it('records the acceptance and a changed texts choice, then opens the claim', async () => {
    const t = await setup({ columns: ['termsAccepted'] });
    const res = await t.post('/terms', form({ _csrf: t.csrf, agree: '1' })); // texts box unticked
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe(`${t.url}?welcome=1`);
    const claim = t.env.ctx.repo.getClaim(t.claim.itemId)!;
    expect(claim.termsAcceptedAt).not.toBeNull();
    expect(claim.smsOptIn).toBe(false);

    const page = await t.get('?welcome=1');
    expect(page.body).toContain(`<h1>${claim.claimNumber}</h1>`);
    expect(page.body).toContain('You&#39;re all set');
    expect((await t.post('/messages', form({ _csrf: t.csrf, message: 'hello' }))).statusCode).toBe(303);

    // The board gets the date and the claimant's choice.
    expect(t.env.ctx.jobs.list().filter((j) => j.type === JOB.termsToMonday).map((j) => JSON.parse(j.payload))).toEqual([{ itemId: claim.itemId, smsOptIn: false }]);
    await t.env.ctx.jobs.drain();
    const write = t.env.monday.callsTo('changeColumnValues').find(([, , v]) => 'date_terms_accepted' in (v as object))!;
    expect(write[2]).toEqual({ date_terms_accepted: { date: businessDate(claim.termsAcceptedAt!) }, [t.env.board.columns.smsOptIn]: null });
    // A refresh reads the board's choice back: the claimant's own.
    expect((await t.env.ctx.services.intake.refreshClaim(claim.itemId))!.smsOptIn).toBe(false);

    // Accepting again changes nothing.
    expect((await t.post('/terms', form({ _csrf: t.csrf, agree: '1', sms: '1' }))).headers.location).toBe(t.url);
    expect(t.env.ctx.repo.getClaim(claim.itemId)!.smsOptIn).toBe(false);
  });

  it('opts a claimant into texts on the board when they tick the box', async () => {
    const t = await setup({ claim: { smsOptIn: false } });
    await t.post('/terms', form({ _csrf: t.csrf, agree: '1', sms: '1' }));
    expect(t.env.ctx.repo.getClaim(t.claim.itemId)!.smsOptIn).toBe(true);
    await t.env.ctx.jobs.drain();
    const writes = t.env.monday.callsTo('changeColumnValues');
    expect(writes.at(-1)![2]).toEqual({ [t.env.board.columns.smsOptIn]: { checked: 'true' } });
    expect((await t.env.ctx.services.intake.refreshClaim(t.claim.itemId))!.smsOptIn).toBe(true);
  });

  it('writes nothing to Monday when the choice is unchanged and there is no date column', async () => {
    const t = await setup();
    await t.post('/terms', form({ _csrf: t.csrf, agree: '1', sms: '1' }));
    expect(t.env.ctx.repo.getClaim(t.claim.itemId)!.termsAcceptedAt).not.toBeNull();
    expect(t.env.ctx.jobs.list().filter((j) => j.type === JOB.termsToMonday)).toEqual([]);
  });

  it('is skipped when REQUIRE_TERMS_ACCEPTANCE is off', async () => {
    const t = await setup({ config: { REQUIRE_TERMS_ACCEPTANCE: false } });
    const page = await t.get();
    expect(page.body).toContain(`<h1>${t.claim.claimNumber}</h1>`);
    expect(page.body).not.toContain('Before you open your claim');
  });

  it('masks phone numbers', () => {
    expect(maskPhone('+16035550100')).toBe('***-***-0100');
    expect(maskPhone('+442079460958')).toBe('***-***-0958');
    expect(maskPhone(null)).toBe('');
    expect(maskPhone('123')).toBe('');
  });
});
