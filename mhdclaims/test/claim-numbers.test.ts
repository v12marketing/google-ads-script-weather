import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseHighLevelWebhook } from '../src/adapters/highlevel/webhook.js';
import { claimColumnIds } from '../src/services/claim-fields.js';
import { claimNumberIndex, normaliseClaimNumber, validClaimNumber } from '../src/domain/claim-number.js';
import { routeInbound } from '../src/services/messaging.js';
import { hashPassword } from '../src/web/admin-auth.js';
import { buildApp } from '../src/web/app.js';
import { addClaimItem, makeTestEnv, type TestEnv } from './helpers.js';

// Each retailer has its own claim numbers, and the team often types one into
// the Claim # column a minute after creating the item (and after we numbered it).

const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const updatesOn = (env: TestEnv, itemId: string) =>
  [...env.monday.updates.values()].filter((u) => u.itemId === itemId).map((u) => u.textBody);
const claimNumberOnBoard = (env: TestEnv, itemId: string) => env.monday.mustItem(itemId).columnValues[env.board.columns.claimNumber]?.text ?? null;
const numberWrites = (env: TestEnv, itemId: string) =>
  env.monday
    .callsTo('changeColumnValues')
    .filter(([, id, v]) => id === itemId && env.board.columns.claimNumber in (v as Record<string, unknown>))
    .map(([, , v]) => (v as Record<string, unknown>)[env.board.columns.claimNumber]);

// A claim taken in (number, contact, confirmation), as the board has it.
async function intakeItem(env: TestEnv, o: Parameters<typeof addClaimItem>[1] = {}, typed?: string) {
  const item = addClaimItem(env, o);
  if (typed !== undefined) env.monday.setText(item.id, env.board.columns.claimNumber, typed);
  await env.ctx.services.intake.handleItemCreated(item.id);
  return item;
}

// The team types into the Claim # column; Monday's webhook refreshes the claim.
async function typeNumber(env: TestEnv, itemId: string, text: string | null) {
  env.monday.setText(itemId, env.board.columns.claimNumber, text);
  return env.ctx.services.intake.refreshClaim(itemId);
}

describe('claim number rules', () => {
  it('normalises and validates any retailer format, keeping HDC- for exactly ours', () => {
    expect(normaliseClaimNumber('  bobs   12345 ')).toBe('BOBS 12345');
    // A plain slash, and dots between or before digits, are fine.
    for (const ok of ['12', 'MHD-2026/0042', 'bob_s.778#2', `${'a'.repeat(39)}1`, 'HDC-000123', 'HDC-1234567', 'BOB/12345', 'REF.AB12', '1.5']) {
      expect(validClaimNumber(ok), ok).toBe(normaliseClaimNumber(ok));
    }
    // Too short or long, other characters, or a mistyped number of ours.
    for (const bad of ['', '1', `${'a'.repeat(40)}1`, "bob's 1", 'A,B', 'x;drop', 'HDC-12', 'HDC 000123', 'hdc000123', 'HDC-0000123', 'HDC-000000']) {
      expect(validClaimNumber(bad), bad).toBeNull();
    }
  });

  it('refuses what the team types when there is no number yet, and anything that reads like a web address', () => {
    // No digit: a placeholder, not a claim number.
    for (const bad of ['N/A', 'TBD', 'NONE', 'PENDING', '--', 'SEE NOTES', 'a'.repeat(40), 'na', '#.#']) {
      expect(validClaimNumber(bad), bad).toBeNull();
    }
    // Would turn into a link in the claimant's mail app.
    for (const bad of ['EVIL.COM/LOGIN', 'evil.com', 'www.x1.net', 'WWW.EVIL1', 'shop.co.uk/1', 'login.example.com/2', 'x1.io', 'a1 b.cd 2']) {
      expect(validClaimNumber(bad), bad).toBeNull();
    }
  });

  it('finds a claim number in text as a whole token, whatever its spacing or case', () => {
    expect(claimNumberIndex('Re: your claim bobs  12345, thanks', 'BOBS 12345')).toBe(15);
    expect(claimNumberIndex('claim 123456 or 12345', '12345')).toBe(16);
    expect(claimNumberIndex('HDC-0000011', 'HDC-000001')).toBe(-1);
    expect(claimNumberIndex('xMHD-1', 'MHD-1')).toBe(-1);
    expect(claimNumberIndex(null, 'MHD-1')).toBe(-1);
    expect(claimNumberIndex('Re: Claim HDC-000001: we still need your reply', 'HDC-000001')).toBe(10);
    expect(claimNumberIndex('(HDC-000001).', 'HDC-000001')).toBe(1);
  });

  it('only looks for numbers of 4 or more characters with a digit, and not inside a longer one joined by - / . _ #', () => {
    // Short numbers turn up in ordinary text.
    expect(claimNumberIndex('I sent 12 photos', '12')).toBe(-1);
    expect(claimNumberIndex('Box A1 was crushed', 'A1')).toBe(-1);
    expect(claimNumberIndex('about 123 of them', '123')).toBe(-1);
    expect(claimNumberIndex('claim ABCD please', 'ABCD')).toBe(-1);
    expect(claimNumberIndex('claim 1234 please', '1234')).toBe(6);
    // Part of a phone number, a date or another reference.
    expect(claimNumberIndex('call me on 603-555-4471', '4471')).toBe(-1);
    expect(claimNumberIndex('order 4471-B', '4471')).toBe(-1);
    expect(claimNumberIndex('ref MHD/4471', '4471')).toBe(-1);
    expect(claimNumberIndex('claim #4471, thanks', '4471')).toBe(7);
    expect(claimNumberIndex('claim 4471.', '4471')).toBe(6);
  });
});

describe('a claim number typed before intake', () => {
  it("keeps the retailer's number, still uses the sequence for ours, and leaves the column as typed", async () => {
    const env = makeTestEnv();
    const first = await intakeItem(env, { email: 'a@example.com', phone: '+16035550101' }, ' mhd 2026-0042 ');
    const claim = env.ctx.repo.getClaim(first.id)!;
    expect(claim.claimNumber).toBe('MHD 2026-0042');
    // The same number once normalised: not rewritten.
    expect(numberWrites(env, first.id)).toEqual([]);
    expect(env.highlevel.emails[0]!.subject).toBe("We've received your claim (MHD 2026-0042)");
    expect([...env.highlevel.contacts.values()][0]!.customFields.claim_number).toBe('MHD 2026-0042');
    expect(updatesOn(env, first.id)).toEqual([]);
    // It took sequence number 1 all the same.
    const second = await intakeItem(env, { email: 'b@example.com', phone: '+16035550102' });
    expect(env.ctx.repo.getClaim(second.id)!.claimNumber).toBe('HDC-000002');
    expect(env.ctx.repo.getClaimByNumber('mhd   2026-0042')!.itemId).toBe(first.id);
  });

  it("numbers the claim from the sequence and tells the team when the typed number is another claim's or unusable", async () => {
    const env = makeTestEnv();
    const a = await intakeItem(env, { email: 'a@example.com', phone: '+16035550101' }, 'BOBS-1');
    const copy = await intakeItem(env, { email: 'b@example.com', phone: '+16035550102' }, 'bobs-1');
    const junk = await intakeItem(env, { email: 'c@example.com', phone: '+16035550103' }, 'call me!');
    expect(env.ctx.repo.getClaim(a.id)!.claimNumber).toBe('BOBS-1');
    expect(env.ctx.repo.getClaim(copy.id)!.claimNumber).toBe('HDC-000002');
    expect(env.ctx.repo.getClaim(junk.id)!.claimNumber).toBe('HDC-000003');
    expect(claimNumberOnBoard(env, copy.id)).toBe('HDC-000002');
    expect(claimNumberOnBoard(env, junk.id)).toBe('HDC-000003');
    expect(updatesOn(env, copy.id)).toEqual([
      `The claim number "BOBS-1" is already used by another claim (Monday item ${a.id}), so this claim keeps HDC-000002, which has been put back in the column. If two retailers use the same number, add something to tell them apart, e.g. a prefix.`,
    ]);
    expect(updatesOn(env, junk.id)[0]).toContain('The claim number "CALL ME!" can\'t be used, so this claim keeps HDC-000003');
  });
});

describe('a claim number typed after intake', () => {
  it('adopts it: the claim, its contact, its emails and its payment link all use the new number', async () => {
    const env = makeTestEnv();
    const item = await intakeItem(env);
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('HDC-000001');
    const writesBefore = env.monday.callsTo('changeColumnValues').length;

    const claim = (await typeNumber(env, item.id, 'bobs 55-123'))!;
    expect(claim.claimNumber).toBe('BOBS 55-123');
    expect(updatesOn(env, item.id)).toEqual(['Claim number changed to BOBS 55-123.']);
    // Left as typed: nothing written back.
    expect(env.monday.callsTo('changeColumnValues')).toHaveLength(writesBefore);
    const contact = env.highlevel.contacts.get(claim.highlevelContactId!)!;
    expect(contact.customFields.claim_number).toBe('BOBS 55-123');

    // A redelivery, or any later refresh, changes nothing more.
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(updatesOn(env, item.id)).toHaveLength(1);

    // What goes out next carries it.
    await env.ctx.services.notifier.notify(claim, 'under_review', {}, { eventKey: 'test:1' });
    expect(env.highlevel.emails.at(-1)!.subject).toBe('Your claim BOBS 55-123 is being reviewed');
    const pay = new URL(env.ctx.services.payment.paymentFormUrl(claim));
    expect(pay.searchParams.get(env.board.paymentForm.claimNumberParam)).toBe('BOBS 55-123');
    expect(pay.searchParams.get(env.board.paymentForm.signatureParam)).toBe(env.ctx.services.payment.paymentSignature('BOBS 55-123'));
    expect(env.ctx.services.templates.vars(claim).claimNumber).toBe('BOBS 55-123');
    // The claimant's first emails gave HDC-000001, so it still finds the claim.
    expect(env.ctx.repo.getClaimByNumber('hdc-000001')!.itemId).toBe(item.id);
  });

  it('is refused once a settlement document has gone out with the claim number', async () => {
    for (const sent of [{ settlementSentAt: new Date().toISOString() }, { settlementSignedAt: new Date().toISOString() }, { settlementAttemptAt: new Date().toISOString() }]) {
      const env = makeTestEnv();
      const item = await intakeItem(env);
      env.ctx.repo.updateClaim(item.id, sent);
      await typeNumber(env, item.id, 'MHD-9');
      const claim = env.ctx.repo.getClaim(item.id)!;
      expect(claim.claimNumber).toBe('HDC-000001');
      expect(claimNumberOnBoard(env, item.id)).toBe('HDC-000001');
      expect(updatesOn(env, item.id)).toEqual(['Claim number not changed: the settlement document already went out with HDC-000001. It has been put back in the column.']);
      expect(env.highlevel.contacts.get(claim.highlevelContactId!)!.customFields.claim_number).toBe('HDC-000001');
      // Once per value typed.
      await typeNumber(env, item.id, 'MHD-9');
      expect(updatesOn(env, item.id)).toHaveLength(1);
    }
  });

  it('puts the claim number back when the column is cleared', async () => {
    const env = makeTestEnv();
    const item = await intakeItem(env);
    await typeNumber(env, item.id, null);
    expect(claimNumberOnBoard(env, item.id)).toBe('HDC-000001');
    expect(updatesOn(env, item.id)).toEqual([]);
    expect(numberWrites(env, item.id)).toEqual(['HDC-000001', 'HDC-000001']); // at intake, and now
    // Our own write fires the column's webhook too: nothing more happens.
    const calls = env.monday.calls.length;
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(env.monday.calls.slice(calls).map((c) => c.method)).toEqual(['getItem']);
  });

  it('puts the claim number back, and says why once per value, for an unusable or taken number', async () => {
    const env = makeTestEnv();
    const other = await intakeItem(env, { email: 'o@example.com', phone: '+16035550109' }, 'BOBS-7');
    const item = await intakeItem(env);
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('HDC-000002');

    await typeNumber(env, item.id, 'not#ok!');
    expect(claimNumberOnBoard(env, item.id)).toBe('HDC-000002');
    await typeNumber(env, item.id, 'not#ok!');
    await typeNumber(env, item.id, 'bobs-7');
    expect(claimNumberOnBoard(env, item.id)).toBe('HDC-000002');
    // Our own number on another claim is taken too, even after it took a retailer's.
    await typeNumber(env, item.id, 'HDC-000001');
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('HDC-000002');
    expect(env.ctx.repo.getClaim(other.id)!.claimNumber).toBe('BOBS-7');

    const notes = updatesOn(env, item.id);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toContain('The claim number "NOT#OK!" can\'t be used');
    expect(notes[1]).toContain(`The claim number "BOBS-7" is already used by another claim (Monday item ${other.id})`);
    expect(notes[2]).toContain(`The claim number "HDC-000001" is already used by another claim (Monday item ${other.id})`);
    expect(numberWrites(env, item.id).filter((v) => v === 'HDC-000002').length).toBeGreaterThanOrEqual(4);
  });

  it("of our own numbers accepts only the claim's own, so a typo can't move the sequence on", async () => {
    const env = makeTestEnv();
    const item = await intakeItem(env);
    for (const typo of ['HDC-000500', 'HDC-1000152', 'HDC-999999999']) {
      await typeNumber(env, item.id, typo);
      expect(env.ctx.repo.getClaim(item.id)!.claimNumber, typo).toBe('HDC-000001');
      expect(claimNumberOnBoard(env, item.id), typo).toBe('HDC-000001');
    }
    expect(updatesOn(env, item.id)).toEqual(
      ['HDC-000500', 'HDC-1000152', 'HDC-999999999'].map(
        (n) => `The claim number "${n}" can't be used, so this claim keeps HDC-000001, which has been put back in the column. HDC numbers are given out by the integration, one per claim; this claim's own is HDC-000001.`,
      ),
    );
    // The sequence carries on from where it was.
    const next = await intakeItem(env, { email: 'n@example.com', phone: '+16035550108' });
    expect(env.ctx.repo.getClaim(next.id)!.claimNumber).toBe('HDC-000002');
    expect(env.ctx.repo.renumberClaim(item.id, 'HDC-000777')).toBe('invalid');

    // Back to its own number from a retailer's is fine.
    await typeNumber(env, item.id, 'MHD 4471');
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('MHD 4471');
    await typeNumber(env, item.id, 'hdc-000001');
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('HDC-000001');
  });

  it('keeps an HDC number an item arrives with at intake (a restore) and moves the sequence past it, as before', async () => {
    const env = makeTestEnv();
    const restored = await intakeItem(env, {}, 'HDC-000500');
    expect(env.ctx.repo.getClaim(restored.id)!.claimNumber).toBe('HDC-000500');
    const next = await intakeItem(env, { email: 'n@example.com', phone: '+16035550108' });
    expect(env.ctx.repo.getClaim(next.id)!.claimNumber).toBe('HDC-000501');
  });

  it("re-syncs the contact's claim number on a later refresh when it failed right after the renumbering", async () => {
    const env = makeTestEnv();
    const item = await intakeItem(env);
    env.monday.setText(item.id, env.board.columns.claimNumber, 'MHD 4471');
    env.highlevel.failNext = 1;
    await expect(env.ctx.services.intake.refreshClaim(item.id)).rejects.toThrow(/simulated failure/);
    const claim = env.ctx.repo.getClaim(item.id)!;
    expect(claim.claimNumber).toBe('MHD 4471');
    expect(env.highlevel.contacts.get(claim.highlevelContactId!)!.customFields.claim_number).toBe('HDC-000001');

    // The job's retry (or any later refresh) finds the claim already renumbered, and still syncs.
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(env.highlevel.contacts.get(claim.highlevelContactId!)!.customFields.claim_number).toBe('MHD 4471');
    expect(updatesOn(env, item.id)).toEqual(['Claim number changed to MHD 4471.']);
    // Done: the next refresh leaves HighLevel alone.
    const upserts = () => env.highlevel.calls.filter((c) => c.method === 'upsertContact').length;
    const before = upserts();
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(upserts()).toBe(before);
  });

  it("doesn't write ours over a number the team typed while the item was being read", async () => {
    const env = makeTestEnv();
    const item = addClaimItem(env);
    // The item as intake reads it has no claim number; the team types the
    // retailer's a moment later, before the write-back.
    const getItem = env.monday.getItem.bind(env.monday);
    let reads = 0;
    vi.spyOn(env.monday, 'getItem').mockImplementation(async (id, columns) => {
      const it = await getItem(id, columns);
      if (++reads === 1) env.monday.setText(item.id, env.board.columns.claimNumber, 'mhd 4471');
      return it;
    });
    await env.ctx.services.intake.handleItemCreated(item.id);
    expect(numberWrites(env, item.id)).toEqual([]);
    expect(claimNumberOnBoard(env, item.id)).toBe('mhd 4471');
    // Monday's webhook for the team's edit refreshes the claim, which takes it up.
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('MHD 4471');

    // After intake too: the column is cleared, and the team types again before ours goes back.
    reads = 0;
    env.monday.setText(item.id, env.board.columns.claimNumber, null);
    vi.mocked(env.monday.getItem).mockImplementation(async (id, columns) => {
      const it = await getItem(id, columns);
      if (++reads === 1) env.monday.setText(item.id, env.board.columns.claimNumber, 'BOBS-12');
      return it;
    });
    await env.ctx.services.intake.refreshClaim(item.id);
    expect(numberWrites(env, item.id)).toEqual([]);
    expect(claimNumberOnBoard(env, item.id)).toBe('BOBS-12');
  });

  it('arrives by webhook from the Claim # column, and our own write-back does not loop', async () => {
    const env = makeTestEnv();
    const app = await buildApp(env.ctx);
    apps.push(app);
    const item = await intakeItem(env);
    const columnEvent = (trigger: string) =>
      app.inject({
        method: 'POST',
        url: `/webhooks/monday/${env.config.WEBHOOK_SECRET}`,
        payload: JSON.stringify({
          event: {
            type: 'update_column_value',
            boardId: Number(env.board.claimsBoardId),
            pulseId: Number(item.id),
            columnId: env.board.columns.claimNumber,
            columnType: 'text',
            value: { value: 'x' },
            triggerUuid: trigger,
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

    env.monday.setText(item.id, env.board.columns.claimNumber, 'mhd 7');
    expect((await columnEvent('t-1')).json()).toMatchObject({ result: 'queued' });
    await env.ctx.jobs.drain();
    expect(env.ctx.repo.getClaim(item.id)!.claimNumber).toBe('MHD 7');

    env.monday.setText(item.id, env.board.columns.claimNumber, '');
    await columnEvent('t-2');
    await env.ctx.jobs.drain();
    expect(claimNumberOnBoard(env, item.id)).toBe('MHD 7');
    // Monday reports that write too; handling it writes nothing.
    const writes = env.monday.callsTo('changeColumnValues').length;
    await columnEvent('t-3');
    await env.ctx.jobs.drain();
    expect(env.monday.callsTo('changeColumnValues')).toHaveLength(writes);
    expect(updatesOn(env, item.id)).toEqual(['Claim number changed to MHD 7.']);
  });
});

describe('an old HDC number after the claim took a retailer\'s', () => {
  async function renumbered() {
    const env = makeTestEnv();
    const item = await intakeItem(env);
    await typeNumber(env, item.id, 'MHD 4471');
    env.highlevel.emails.length = 0;
    return { env, item, claim: env.ctx.repo.getClaim(item.id)! };
  }

  it('still finds the claim: claim lookups, the admin search and email replies', async () => {
    const { env, item, claim } = await renumbered();
    expect(env.ctx.repo.getClaimByNumber('HDC-000001')?.itemId).toBe(item.id);
    expect(claim.seq).toBe(1);
    // Only exactly ours, and only when no claim goes by it.
    expect(env.ctx.repo.getClaimByNumber('HDC-000002')).toBeNull();
    expect(env.ctx.repo.getClaimByNumber('HDC 000001')).toBeNull();

    // "Manage your claim" by number.
    await env.ctx.services.auth.sendClaimLinkForNumber('HDC-000001');
    await vi.waitFor(() => expect(env.highlevel.emails).toHaveLength(1));
    expect(env.highlevel.emails[0]!.text).toContain(`MHD 4471 — ${env.ctx.services.tokens.portalUrl(claim)}`);

    // A reply quoting our first email, from a contact with a newer claim.
    const other = await intakeItem(env, { email: 'jane@example.com', phone: '+16035550100' });
    const otherClaim = env.ctx.repo.getClaim(other.id)!;
    expect(otherClaim.highlevelContactId).toBe(claim.highlevelContactId);
    const route = routeInbound(env.ctx.repo.findClaimsByContact(claim.highlevelContactId!), {
      channel: 'email',
      subject: "Re: We've received your claim (HDC-000001)",
      body: 'Here are the photos',
    });
    expect(route?.claim.itemId).toBe(item.id);
  });

  it('finds the claim in the admin search', async () => {
    const passwordHash = await hashPassword('pw-for-tests');
    const env = makeTestEnv({ config: { ADMIN_PASSWORD_HASH: passwordHash } });
    const item = await intakeItem(env);
    await typeNumber(env, item.id, 'MHD 4471');
    const app = await buildApp(env.ctx);
    apps.push(app);
    const auth = { authorization: `Basic ${Buffer.from('admin:pw-for-tests').toString('base64')}` };
    for (const q of ['HDC-000001', 'hdc-1', '1']) {
      const res = await app.inject({ url: `/admin/claims?q=${encodeURIComponent(q)}`, headers: auth });
      expect(res.statusCode, q).toBe(200);
      expect(res.body, q).toContain('<h1>Claim MHD 4471</h1>');
    }
  });
});

describe('retailer claim numbers elsewhere', () => {
  it('routes an email reply by the retailer number it names', () => {
    const env = makeTestEnv();
    const make = (claimNumber: string, email: string, phone: string) =>
      env.ctx.repo.createClaim(
        {
          itemId: String(Math.floor(Math.random() * 1e9)),
          claimantName: 'Jane Doe',
          firstName: 'Jane',
          email,
          phone,
          smsOptIn: false,
          statusKey: 'under_review',
          statusLabel: 'Under review',
          amountClaimed: null,
          receivedAt: new Date().toISOString(),
          claimNumber,
        },
        (id, v) => env.ctx.services.tokens.tokenHash(env.ctx.services.tokens.portalToken(id, v)),
      ).claim;
    const older = make('BOBS 101', 'j@example.com', '+16035550101');
    const newer = make('HDC-000777', 'j@example.com', '+16035550102');
    const route = routeInbound([newer, older], { channel: 'email', subject: 'Re: Your delivery damage claim bobs 101', body: 'Photos attached' });
    expect(route?.claim.itemId).toBe(older.itemId);
    // The earliest mention wins.
    expect(routeInbound([newer, older], { channel: 'sms', subject: null, body: 'about HDC-000777, not BOBS 101' })?.claim.itemId).toBe(newer.itemId);
  });

  it("accepts a retailer's number from HighLevel's claim_number field", () => {
    expect(parseHighLevelWebhook({ hdc_event: 'document_declined', contact_id: 'c1', claim_number: ' bobs  101 ' })).toMatchObject({ claimNumber: 'BOBS 101' });
    expect(parseHighLevelWebhook({ hdc_event: 'document_declined', contact_id: 'c1', claim_number: 'HDC-12' })).toMatchObject({ claimNumber: null });
  });
});

describe('the client column', () => {
  it('is read only when configured', () => {
    expect(claimColumnIds(makeTestEnv().board)).not.toContain('status_client');
    expect(claimColumnIds(makeTestEnv({ columns: ['client'] }).board)).toContain('status_client');
  });

  it("caches the item's client, refreshes it, and offers it to templates as {{clientName}}", async () => {
    const env = makeTestEnv({ columns: ['client'] });
    const item = addClaimItem(env);
    env.monday.setText(item.id, env.board.columns.client!, 'My Home Delivery', 'status');
    await env.ctx.services.intake.handleItemCreated(item.id);
    let claim = env.ctx.repo.getClaim(item.id)!;
    expect(claim.clientName).toBe('My Home Delivery');
    const { templates } = env.ctx.services;
    expect(templates.render('Your {{clientName}} delivery', templates.vars(claim))).toBe('Your My Home Delivery delivery');

    env.monday.setText(item.id, env.board.columns.client!, "Bob's Discount Furniture", 'status');
    claim = (await env.ctx.services.intake.refreshClaim(item.id))!;
    expect(claim.clientName).toBe("Bob's Discount Furniture");

    env.monday.setText(item.id, env.board.columns.client!, null, 'status');
    claim = (await env.ctx.services.intake.refreshClaim(item.id))!;
    expect(claim.clientName).toBeNull();
    expect(templates.vars(claim).clientName).toBe('');
  });
});
