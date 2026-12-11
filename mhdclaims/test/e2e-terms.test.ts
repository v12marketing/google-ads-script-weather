import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MondayItem } from '../src/adapters/monday/types.js';
import { businessDate } from '../src/services/claim-fields.js';
import { buildApp } from '../src/web/app.js';
import { DEVICE_COOKIE } from '../src/web/routes/portal.js';
import { addClaimItem, makeTestEnv, type TestEnv } from './helpers.js';

// End to end with the terms page on, as in production (REQUIRE_TERMS_ACCEPTANCE
// defaults to true; testConfig turns it off for the other tests). A claim the
// team opened, driven only from the outside: Monday webhooks posted to the HTTP
// endpoint, the claimant's browser on the portal, and the job queue drained in
// between, as the worker would. Steps run in order and share state.

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082',
  'hex',
);

let env: TestEnv;
let app: FastifyInstance;
let item: MondayItem;
let portalUrl = '';
let cookie = '';
let csrf = '';
let trigger = 0;

beforeAll(async () => {
  // The invitation goes out as soon as its job runs, so the test needn't move the clock.
  env = makeTestEnv({ columns: ['source', 'noContact', 'termsAccepted'], config: { REQUIRE_TERMS_ACCEPTANCE: true, INVITE_DELAY_MINUTES: 0 } });
  app = await buildApp(env.ctx);
});
afterAll(async () => {
  await app?.close();
});

const drain = () => env.ctx.jobs.drain();

async function mondayWebhook(type: string, fields: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: `/webhooks/monday/${env.config.WEBHOOK_SECRET}`,
    payload: JSON.stringify({
      event: { app: 'monday', type, triggerTime: new Date().toISOString(), userId: 111, boardId: Number(env.board.claimsBoardId), pulseId: Number(item.id), triggerUuid: `terms-${++trigger}`, ...fields },
    }),
    headers: { 'content-type': 'application/json' },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { result?: string };
}

const form = (fields: Record<string, string>) => ({
  payload: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
});

function multipart(parts: Array<{ name: string; value?: string; filename?: string; type?: string; data?: Buffer }>) {
  const boundary = `----hdcterms${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const head =
      p.filename !== undefined
        ? `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.type ?? 'application/octet-stream'}\r\n\r\n`
        : `Content-Disposition: form-data; name="${p.name}"\r\n\r\n`;
    chunks.push(Buffer.from(`--${boundary}\r\n${head}`), p.data ?? Buffer.from(p.value ?? ''), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const browserGet = (url: string) => app.inject({ method: 'GET', url, cookies: cookie ? { [DEVICE_COOKIE]: cookie } : {} });
const browserPost = (url: string, body: { payload: string | Buffer; headers: Record<string, string> }) =>
  app.inject({ method: 'POST', url, cookies: cookie ? { [DEVICE_COOKIE]: cookie } : {}, ...body });
const csrfFrom = (page: string): string => page.match(/name="_csrf" value="([^"]+)"/)![1]!;
const updatesOnClaim = () =>
  env.monday
    .callsTo('createUpdate')
    .filter(([id]) => id === item.id)
    .map(([, body]) => String(body));

describe('end to end with the terms page on: invitation, sign-in, terms, message, upload', () => {
  it('(a) a claim the team opens gets the invitation with its private link', async () => {
    item = addClaimItem(env, { name: 'Jane Doe', email: 'jane@example.com', phone: '+16035550100', smsOptIn: true, source: 'Phone' });
    expect(await mondayWebhook('create_pulse', { pulseName: 'Jane Doe', groupId: 'topics' })).toMatchObject({ result: 'queued' });
    await drain();
    expect(env.highlevel.emails.map((e) => e.subject)).toEqual(['Your delivery damage claim HDC-000001']);
    expect(env.highlevel.sms).toEqual([]); // the invitation is email only
    portalUrl = new URL(env.highlevel.emails[0]!.text.match(/https:\/\/claims\.test\/c\/[A-Za-z0-9_-]{43}/)![0]).pathname;
  });

  it('(b) the link asks for a code; once verified, the browser sees the terms, not the claim', async () => {
    const first = await browserGet(portalUrl);
    expect(first.body).toContain('Open your claim');
    cookie = (first.cookies as Array<{ name: string; value: string }>).find((c) => c.name === DEVICE_COOKIE)!.value;
    csrf = csrfFrom(first.body);
    expect((await browserPost(`${portalUrl}/code`, form({ _csrf: csrf }))).statusCode).toBe(303);
    const code = env.highlevel.emails.at(-1)!.text.match(/^(\d{6})$/m)![1]!;
    const verified = await browserPost(`${portalUrl}/verify`, form({ _csrf: csrf, code }));
    expect(verified.headers.location).toBe(`${portalUrl}?verified=1`);

    const terms = await browserGet(`${portalUrl}?verified=1`);
    expect(terms.statusCode).toBe(200);
    expect(terms.body).toContain('<h1>Before you open your claim</h1>');
    expect(terms.body).not.toContain('id="messages"');
    // Messages and uploads wait for the terms.
    expect((await browserPost(`${portalUrl}/messages`, form({ _csrf: csrf, message: 'too early' }))).statusCode).toBe(403);
    const early = await browserPost(`${portalUrl}/files`, multipart([{ name: '_csrf', value: csrf }, { name: 'files', filename: 'early.png', type: 'image/png', data: PNG }]));
    expect(early.statusCode).toBe(403);
    expect(env.ctx.repo.listMessages(item.id).filter((m) => m.direction === 'from_claimant')).toEqual([]);
    expect(env.ctx.repo.listFiles(item.id)).toEqual([]);
  });

  it('(c) accepting the terms (declining texts) opens the claim and is written to the board', async () => {
    const accepted = await browserPost(`${portalUrl}/terms`, form({ _csrf: csrf, agree: '1' }));
    expect(accepted.statusCode).toBe(303);
    expect(accepted.headers.location).toBe(`${portalUrl}?welcome=1`);
    const page = await browserGet(`${portalUrl}?welcome=1`);
    expect(page.body).toContain('<h1>HDC-000001</h1>');
    expect(page.body).toContain('id="messages"');
    const claim = env.ctx.repo.getClaim(item.id)!;
    expect(claim.termsAcceptedAt).not.toBeNull();
    expect(claim.smsOptIn).toBe(false);

    await drain();
    const c = env.board.columns;
    const write = env.monday.callsTo('changeColumnValues').find(([, , v]) => c.termsAccepted! in (v as object))!;
    expect(write[2]).toEqual({ [c.termsAccepted!]: { date: businessDate(claim.termsAcceptedAt!) }, [c.smsOptIn]: null });
  });

  it('(d) a message and an upload from the claim page reach Monday and the team', async () => {
    const posted = await browserPost(`${portalUrl}/messages`, form({ _csrf: csrf, message: 'Photos of the box attached.' }));
    expect(posted.statusCode).toBe(303);
    const uploaded = await browserPost(
      `${portalUrl}/files`,
      multipart([
        { name: '_csrf', value: csrf },
        { name: 'files', filename: 'box.png', type: 'image/png', data: PNG },
      ]),
    );
    expect(uploaded.statusCode).toBe(303);
    expect(uploaded.headers.location).toBe(`${portalUrl}?uploaded=1#files`);
    await drain();

    const updates = updatesOnClaim();
    expect(updates.some((u) => u.includes('From claimant (claim page):') && u.includes('Photos of the box attached.'))).toBe(true);
    expect(env.monday.callsTo('uploadFileToColumn')).toEqual([[item.id, env.board.columns.claimantUploads, 'box.png']]);
    expect(env.monday.notifications.map((n) => n.text).sort()).toEqual(
      ['HDC-000001: new file from the claimant', 'HDC-000001: new file from the claimant', 'HDC-000001: new message from the claimant', 'HDC-000001: new message from the claimant'],
    );
  });

  it('(e) the team answers: by email only, as the claimant declined texts', async () => {
    const before = env.highlevel.emails.length;
    const u = env.monday.addTeamUpdate(item.id, 'To claimant: thanks, we have everything we need');
    await mondayWebhook('create_update', { body: `<p>${u.textBody}</p>`, textBody: u.textBody, updateId: Number(u.id), replyId: null });
    await drain();
    expect(env.highlevel.emails).toHaveLength(before + 1);
    expect(env.highlevel.emails.at(-1)!.subject).toBe('New message about your claim HDC-000001');
    expect(env.highlevel.sms).toEqual([]);
    const page = await browserGet(portalUrl);
    expect(page.body).toContain('thanks, we have everything we need');
  });
});
