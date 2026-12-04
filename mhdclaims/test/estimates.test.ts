import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { visibleFileColumns } from '../src/board-config.js';
import { JOB } from '../src/services/contracts.js';
import { buildApp } from '../src/web/app.js';
import { DEVICE_COOKIE } from '../src/web/routes/portal.js';
import { addClaimItem, makeTestEnv, type OptionalColumn, type TestEnv } from './helpers.js';

// Damage type on the claim page, and repair estimates: a claimant-visible file
// column both the team and the claimant add to.

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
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

function multipart(parts: Array<{ name: string; value?: string; filename?: string; type?: string; data?: Buffer }>) {
  const boundary = `----hdcest${Math.random().toString(16).slice(2)}`;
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

const csrfFrom = (body: string): string => body.match(/name="_csrf" value="([^"]+)"/)![1]!;

// A claim taken in from an item, and a verified browser on its claim page.
async function setup(columns: OptionalColumn[], prepare: (env: TestEnv, itemId: string) => void = () => {}) {
  const env = makeTestEnv({ columns });
  const item = addClaimItem(env);
  prepare(env, item.id);
  await env.ctx.services.intake.handleItemCreated(item.id);
  const app = await buildApp(env.ctx);
  apps.push(app);
  const claim = env.ctx.repo.getClaim(item.id)!;
  const url = `/c/${env.ctx.services.tokens.portalToken(claim.itemId, claim.tokenVersion)}`;
  const first = await app.inject({ url });
  const cookie = (first.cookies as Array<{ name: string; value: string }>).find((c) => c.name === DEVICE_COOKIE)!.value;
  const send = (u: string, body: ReturnType<typeof form> | ReturnType<typeof multipart>) =>
    app.inject({ method: 'POST', url: u, cookies: { [DEVICE_COOKIE]: cookie }, ...body });
  await send(`${url}/code`, form({ _csrf: csrfFrom(first.body) }));
  const code = env.highlevel.emails.at(-1)!.text.match(/^(\d{6})$/m)![1]!;
  await send(`${url}/verify`, form({ _csrf: csrfFrom(first.body), code }));
  const page = async () => (await app.inject({ url, cookies: { [DEVICE_COOKIE]: cookie } })).body;
  return { env, app, item, claim, url, send, page };
}

const section = (body: string, id: string) => new RegExp(`<section class="card" id="${id}"[\\s\\S]*?</section>`).exec(body)![0];
const group = (files: string, heading: string) => new RegExp(`<h3>${heading}</h3>\\s*<ul[^>]*>([\\s\\S]*?)</ul>`).exec(files)?.[1] ?? null;

describe('damage type', () => {
  it('is cached from the board and shown under the claim number', async () => {
    const t = await setup(['damageType'], (env, itemId) => env.monday.setText(itemId, env.board.columns.damageType!, 'Torn upholstery', 'dropdown'));
    expect(t.claim.damageType).toBe('Torn upholstery');
    expect(await t.page()).toMatch(/<\/p>\s*<p class="claim-detail small muted">Damage type: Torn upholstery<\/p>\s*<\/header>/);

    t.env.monday.setText(t.item.id, t.env.board.columns.damageType!, null, 'dropdown');
    await t.env.ctx.services.intake.refreshClaim(t.item.id);
    expect(await t.page()).not.toContain('Damage type');
  });

  it('is not shown without the column', async () => {
    const t = await setup([]);
    expect(t.claim.damageType).toBeNull();
    expect(await t.page()).not.toContain('claim-detail');
  });
});

describe('repair estimates', () => {
  it('make the estimates column claimant-visible, credited to the team, and subscribed', () => {
    const env = makeTestEnv({ columns: ['estimates'] });
    expect(visibleFileColumns(env.board)).toContainEqual({ columnId: 'file_estimates', source: 'team' });
    expect(visibleFileColumns(makeTestEnv().board).map((c) => c.columnId)).not.toContain('file_estimates');
  });

  it("shows the team's estimates in their own group", async () => {
    const t = await setup(['estimates']);
    const { env } = t;
    env.monday.attachFile(t.item.id, env.board.columns.estimates!, { name: 'repair-quote.pdf', mimeType: 'application/pdf', data: PDF });
    env.monday.attachFile(t.item.id, env.board.sharedFileColumns[0]!, { name: 'letter.pdf', mimeType: 'application/pdf', data: PDF });
    await env.ctx.services.files.syncFiles(t.item.id);
    const files = section(await t.page(), 'files');
    expect(group(files, 'Estimates')).toMatch(/repair-quote\.pdf<\/a> <span class="muted small">[^<]*From the claims team<\/span>/);
    expect(group(files, 'Estimates')).not.toContain('letter.pdf');
    expect(group(files, 'Documents')).toContain('letter.pdf');
    expect(group(files, 'Documents')).not.toContain('repair-quote.pdf');
  });

  it('lets the claimant add an estimate, which goes to the estimates column and shows as theirs', async () => {
    const t = await setup(['estimates']);
    const { env } = t;
    const before = await t.page();
    expect(before).toMatch(/<legend>What are you adding\?<\/legend>[\s\S]*value="files" checked><span>Photos or documents<\/span>[\s\S]*value="estimate"><span>Repair estimate<\/span>/);
    // The choice comes before the file input, so a browser sends it first.
    expect(before.indexOf('name="kind"')).toBeLessThan(before.indexOf('name="files"'));

    const res = await t.send(
      `${t.url}/files`,
      multipart([
        { name: '_csrf', value: csrfFrom(before) },
        { name: 'kind', value: 'estimate' },
        { name: 'files', filename: 'my-quote.pdf', type: 'application/pdf', data: PDF },
      ]),
    );
    expect(res.statusCode).toBe(303);
    const [f] = env.ctx.repo.listFiles(t.item.id);
    expect(f).toMatchObject({ name: 'my-quote.pdf', source: 'claimant', columnId: 'file_estimates', mondayAssetId: null });
    // On the claim page at once, as the claimant's.
    expect(group(section(await t.page(), 'files'), 'Estimates')).toMatch(/my-quote\.pdf<\/a> <span class="muted small">[^<]*Added by you<\/span>/);

    await env.ctx.jobs.drain();
    expect(env.monday.callsTo('uploadFileToColumn')).toEqual([[t.item.id, 'file_estimates', 'my-quote.pdf']]);
    const updates = env.monday.callsTo('createUpdate').map(([, body]) => String(body));
    expect(updates).toContain('<p>Claimant added a repair estimate, my-quote.pdf, on the claim page.</p>');
    expect(env.monday.notifications.map((n) => n.text)).toContain(`${t.claim.claimNumber}: new repair estimate from the claimant`);

    // Monday then reports the column change: the estimate is linked, not copied again.
    await env.ctx.services.files.syncFiles(t.item.id);
    expect(env.ctx.repo.listFiles(t.item.id)).toHaveLength(1);
    expect(env.ctx.repo.listFiles(t.item.id)[0]).toMatchObject({ source: 'claimant', columnId: 'file_estimates' });
  });

  it('keeps photos and documents as before when that is chosen', async () => {
    const t = await setup(['estimates']);
    const page = await t.page();
    await t.send(
      `${t.url}/files`,
      multipart([
        { name: '_csrf', value: csrfFrom(page) },
        { name: 'kind', value: 'files' },
        { name: 'files', filename: 'box.png', type: 'image/png', data: PNG },
      ]),
    );
    await t.env.ctx.jobs.drain();
    expect(t.env.monday.callsTo('uploadFileToColumn')).toEqual([[t.item.id, t.env.board.columns.claimantUploads, 'box.png']]);
    expect(group(section(await t.page(), 'files'), 'Photos')).toContain('box.png');
  });

  it('without the column: no choice on the page, and an estimate sent anyway lands with the claimant uploads', async () => {
    const t = await setup([]);
    const page = await t.page();
    expect(page).not.toContain('What are you adding?');
    expect(page).not.toContain('<h3>Estimates</h3>');
    await t.send(
      `${t.url}/files`,
      multipart([
        { name: '_csrf', value: csrfFrom(page) },
        { name: 'kind', value: 'estimate' },
        { name: 'files', filename: 'quote.pdf', type: 'application/pdf', data: PDF },
      ]),
    );
    await t.env.ctx.jobs.drain();
    expect(t.env.monday.callsTo('uploadFileToColumn')).toEqual([[t.item.id, t.env.board.columns.claimantUploads, 'quote.pdf']]);
    expect(t.env.monday.callsTo('createUpdate').map(([, b]) => String(b))).toContain('<p>Claimant added quote.pdf on the claim page.</p>');
  });

  it('team-added estimates sync from the column webhook', async () => {
    const env = makeTestEnv({ columns: ['estimates'] });
    const app = await buildApp(env.ctx);
    apps.push(app);
    const item = addClaimItem(env);
    await env.ctx.services.intake.handleItemCreated(item.id);
    env.monday.attachFile(item.id, 'file_estimates', { name: 'quote.pdf', mimeType: 'application/pdf', data: PDF });
    const res = await app.inject({
      method: 'POST',
      url: `/webhooks/monday/${env.config.WEBHOOK_SECRET}`,
      payload: JSON.stringify({
        event: { type: 'update_column_value', boardId: Number(env.board.claimsBoardId), pulseId: Number(item.id), columnId: 'file_estimates', columnType: 'file', value: { files: [] }, triggerUuid: 'est-1' },
      }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.json()).toMatchObject({ result: 'queued' });
    expect(env.ctx.jobs.list().some((j) => j.type === JOB.mondayColumnChanged && JSON.parse(j.payload).columnId === 'file_estimates')).toBe(true);
    await env.ctx.jobs.drain();
    expect(env.ctx.repo.listFiles(item.id).map((f) => [f.name, f.source, f.columnId])).toEqual([['quote.pdf', 'team', 'file_estimates']]);
  });
});
