import { randomBytes } from 'node:crypto';
import type { AppConfig } from '../../config.js';
import { nowIso, type Db } from '../../db/index.js';
import { formatUsd, toE164 } from './client.js';
import { claimBeingSentFor } from './send-scope.js';
import type {
  ContactDetails,
  ContactIdentity,
  ContactInput,
  HighLevelApi,
  SendEmailInput,
  SendSmsInput,
  SentDocument,
  SettlementDocumentRef,
  SettlementRequest,
  SignedDocumentCheck,
} from './types.js';

// The stand-in for HighLevel on the test site (DEMO_MODE=true; src/server.ts
// uses it instead of HighLevelClient). It sends nothing. Every email, text and
// settlement document is kept in demo_outbox instead, where the claim page and
// /admin (Outbox) show it, and a settlement document is signed or declined on
// our own page (/demo/sign/<id>, web/routes/demo.ts) instead of HighLevel's.
// Contacts follow HighLevel's rules (the same as fake.ts) and are kept in
// demo_contacts, so their ids survive a restart. Every bit of state is in the
// database: any instance over the same database sees the same thing.

export type DemoChannel = 'email' | 'sms' | 'document';
export type DemoDocumentStatus = 'sent' | 'signed' | 'declined';

export interface DemoOutboxEntry {
  id: number;
  createdAt: string;
  // The claim it was sent for, when known.
  itemId: string | null;
  channel: DemoChannel;
  contactId: string;
  // The contact's email (email, document) or phone (text) at the time.
  toAddress: string | null;
  subject: string | null;
  // Email: the plain-text version; text: the message; document: what HighLevel's email would say.
  body: string;
  html: string | null;
  // Settlement documents only.
  documentId: string | null;
  claimNumber: string | null;
  claimantName: string | null;
  amount: number | null;
  status: DemoDocumentStatus | null;
  signedAt: string | null;
  signerIp: string | null;
}

interface OutboxRow {
  id: number;
  created_at: string;
  item_id: string | null;
  channel: DemoChannel;
  contact_id: string;
  to_address: string | null;
  subject: string | null;
  body: string;
  html: string | null;
  document_id: string | null;
  claim_number: string | null;
  claimant_name: string | null;
  amount: number | null;
  status: DemoDocumentStatus | null;
  signed_at: string | null;
  signer_ip: string | null;
}

const toEntry = (r: OutboxRow): DemoOutboxEntry => ({
  id: r.id,
  createdAt: r.created_at,
  itemId: r.item_id,
  channel: r.channel,
  contactId: r.contact_id,
  toAddress: r.to_address,
  subject: r.subject,
  body: r.body,
  html: r.html,
  documentId: r.document_id,
  claimNumber: r.claim_number,
  claimantName: r.claimant_name,
  amount: r.amount,
  status: r.status,
  signedAt: r.signed_at,
  signerIp: r.signer_ip,
});

// Our document ids: 96 random bits, so a signing link can't be guessed from
// another one. Also within the webhook parser's id format.
export const DEMO_DOCUMENT_ID_RE = /^demo_doc_[A-Za-z0-9_-]{16}$/;
const newDocumentId = (): string => `demo_doc_${randomBytes(12).toString('base64url')}`;

// Where the claimant signs a demo document (web/routes/demo.ts).
export const demoSignUrl = (publicBaseUrl: string, documentId: string): string =>
  `${publicBaseUrl.replace(/\/+$/, '')}/demo/sign/${encodeURIComponent(documentId)}`;

// What the stand-in "sent", for the claim page, /admin and the signing page.
export class DemoOutbox {
  constructor(private readonly db: Db) {}

  record(e: {
    itemId: string | null;
    channel: DemoChannel;
    contactId: string;
    toAddress: string | null;
    subject: string | null;
    body: string;
    html?: string | null;
    document?: { documentId: string; claimNumber: string; claimantName: string; amount: number };
  }): number {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO demo_outbox (created_at, item_id, channel, contact_id, to_address, subject, body, html,
           document_id, claim_number, claimant_name, amount, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        now,
        e.itemId,
        e.channel,
        e.contactId,
        e.toAddress,
        e.subject,
        e.body,
        e.html ?? null,
        e.document?.documentId ?? null,
        e.document?.claimNumber ?? null,
        e.document?.claimantName ?? null,
        e.document?.amount ?? null,
        e.document ? 'sent' : null,
        now,
      );
    return Number(res.lastInsertRowid);
  }

  // Newest first. itemId: that claim's only; beforeId: older than that entry (paging).
  list(o: { itemId?: string; beforeId?: number; limit: number }): DemoOutboxEntry[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (o.itemId !== undefined) {
      where.push('item_id = ?');
      params.push(o.itemId);
    }
    if (o.beforeId !== undefined) {
      where.push('id < ?');
      params.push(o.beforeId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM demo_outbox ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...params, o.limit) as OutboxRow[];
    return rows.map(toEntry);
  }

  document(documentId: string): DemoOutboxEntry | null {
    const r = this.db.prepare("SELECT * FROM demo_outbox WHERE channel = 'document' AND document_id = ?").get(documentId) as OutboxRow | undefined;
    return r ? toEntry(r) : null;
  }

  // Documents sent to the contact at or after `since`, oldest first.
  documentsFor(contactId: string, since: string): DemoOutboxEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM demo_outbox WHERE channel = 'document' AND contact_id = ? AND created_at >= ? ORDER BY created_at, id")
      .all(contactId, since) as OutboxRow[];
    return rows.map(toEntry);
  }

  // The claimant signed or declined the document on the signing page. Only a
  // document still out for signing changes, so a second press does nothing:
  // true when this call recorded the answer.
  answer(documentId: string, answer: 'signed' | 'declined', signerIp: string | null): boolean {
    const now = nowIso();
    return (
      this.db
        .prepare(
          `UPDATE demo_outbox SET status = ?, signed_at = ?, signer_ip = ?, updated_at = ?
           WHERE channel = 'document' AND document_id = ? AND status = 'sent'`,
        )
        .run(answer, answer === 'signed' ? now : null, answer === 'signed' ? signerIp : null, now, documentId).changes === 1
    );
  }
}

interface ContactRow {
  id: string;
  name: string;
  first_name: string;
  email: string | null;
  phone: string | null;
  sms_opt_in: number;
  tags: string;
  custom_fields: string;
}

const identity = (c: ContactRow): ContactIdentity => ({ id: c.id, email: c.email, phone: c.phone });
const parseList = (s: string): string[] => JSON.parse(s) as string[];
const parseFields = (s: string): Record<string, string> => JSON.parse(s) as Record<string, string>;

const notSigned = (reason: string, signUrl: string | null = null): SignedDocumentCheck => ({
  signed: false,
  reason,
  signedAt: null,
  signerIp: null,
  documentName: null,
  signUrl,
});

export class DemoHighLevel implements HighLevelApi {
  readonly outbox: DemoOutbox;

  constructor(
    private readonly db: Db,
    private readonly config: Pick<AppConfig, 'PUBLIC_BASE_URL'>,
  ) {
    this.outbox = new DemoOutbox(db);
  }

  // ---- contacts ----

  private contact(id: string): ContactRow | null {
    return (this.db.prepare('SELECT * FROM demo_contacts WHERE id = ?').get(id) as ContactRow | undefined) ?? null;
  }

  private mustContact(id: string): ContactRow {
    const c = this.contact(id);
    if (!c) throw new Error(`HighLevel (test site): contact ${id} not found`);
    return c;
  }

  private save(c: ContactRow): void {
    this.db
      .prepare(
        `UPDATE demo_contacts SET name = ?, first_name = ?, email = ?, phone = ?, sms_opt_in = ?, tags = ?, custom_fields = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(c.name, c.first_name, c.email, c.phone, c.sms_opt_in, c.tags, c.custom_fields, nowIso(), c.id);
  }

  // HighLevel's default duplicate rule: an existing contact with the same email
  // OR phone is updated, and every field sent overwrites its value, so a phone
  // match takes on the new email. When the email and the phone match two
  // different contacts, the email's is updated and the phone is ignored. Fields
  // not sent (null) keep the contact's value. As the real client: the phone in
  // E.164, and an error when there is neither.
  async upsertContact(input: ContactInput): Promise<ContactIdentity> {
    const email = input.email?.trim() || null;
    const phone = toE164(input.phone);
    if (!email && !phone) throw new Error('HighLevel (test site) upsertContact: the claim has no usable email or phone');
    return this.db.transaction((): ContactIdentity => {
      const byEmail = email
        ? (this.db.prepare('SELECT * FROM demo_contacts WHERE lower(email) = lower(?) ORDER BY created_at, id LIMIT 1').get(email) as ContactRow | undefined)
        : undefined;
      const byPhone = phone
        ? (this.db.prepare('SELECT * FROM demo_contacts WHERE phone = ? ORDER BY created_at, id LIMIT 1').get(phone) as ContactRow | undefined)
        : undefined;
      const c = byEmail ?? byPhone;
      if (c) {
        const phoneIgnored = !!byEmail && !!byPhone && byPhone.id !== byEmail.id;
        const updated: ContactRow = {
          ...c,
          name: input.name,
          first_name: input.firstName,
          email: email ?? c.email,
          phone: phone && !phoneIgnored ? phone : c.phone,
          sms_opt_in: input.smsOptIn ? 1 : 0,
          tags: JSON.stringify([...new Set([...parseList(c.tags), ...(input.tags ?? [])])]),
          custom_fields: JSON.stringify({ ...parseFields(c.custom_fields), ...input.customFields }),
        };
        this.save(updated);
        return identity(updated);
      }
      const now = nowIso();
      const created: ContactRow = {
        id: `demo_contact_${randomBytes(6).toString('hex')}`,
        name: input.name,
        first_name: input.firstName,
        email,
        phone,
        sms_opt_in: input.smsOptIn ? 1 : 0,
        tags: JSON.stringify(input.tags ?? []),
        custom_fields: JSON.stringify(input.customFields ?? {}),
      };
      this.db
        .prepare(
          `INSERT INTO demo_contacts (id, name, first_name, email, phone, sms_opt_in, tags, custom_fields, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(created.id, created.name, created.first_name, created.email, created.phone, created.sms_opt_in, created.tags, created.custom_fields, now, now);
      return identity(created);
    })();
  }

  async getContact(contactId: string): Promise<ContactIdentity | null> {
    const c = this.contact(contactId);
    return c ? identity(c) : null;
  }

  async updateContact(contactId: string, details: ContactDetails): Promise<void> {
    const c = this.contact(contactId);
    if (!c) return;
    let phone = c.phone;
    if (details.phone === null) phone = null;
    else if (details.phone !== undefined) {
      phone = toE164(details.phone);
      if (!phone) throw new Error('HighLevel (test site) updateContact: not a usable phone number');
    }
    this.save({
      ...c,
      name: details.name ?? c.name,
      first_name: details.firstName ?? c.first_name,
      email: details.email !== undefined ? details.email.trim() : c.email,
      phone,
      custom_fields: JSON.stringify({ ...parseFields(c.custom_fields), ...details.customFields }),
    });
  }

  async updateContactFields(contactId: string, customFields: Record<string, string>): Promise<void> {
    const c = this.contact(contactId);
    if (c) this.save({ ...c, custom_fields: JSON.stringify({ ...parseFields(c.custom_fields), ...customFields }) });
  }

  async addTags(contactId: string, tags: string[]): Promise<void> {
    const c = this.contact(contactId);
    if (c) this.save({ ...c, tags: JSON.stringify([...new Set([...parseList(c.tags), ...tags])]) });
  }

  async removeTags(contactId: string, tags: string[]): Promise<void> {
    const c = this.contact(contactId);
    if (c) this.save({ ...c, tags: JSON.stringify(parseList(c.tags).filter((t) => !tags.includes(t))) });
  }

  // The contact's custom fields (claim_number, settlement_amount, portal_url),
  // which HighLevel's documents and workflows merge from. For tests.
  contactFields(contactId: string): Record<string, string> {
    const c = this.contact(contactId);
    return c ? parseFields(c.custom_fields) : {};
  }

  // ---- messages: kept, never sent ----

  async sendEmail(input: SendEmailInput): Promise<{ messageId: string | null }> {
    const c = this.mustContact(input.contactId);
    if (!c.email) throw new Error(`HighLevel (test site): contact ${c.id} has no email address`);
    const id = this.outbox.record({
      itemId: claimBeingSentFor(),
      channel: 'email',
      contactId: c.id,
      toAddress: c.email,
      subject: input.subject,
      body: input.text,
      html: input.html,
    });
    return { messageId: `demo_msg_${id}` };
  }

  async sendSms(input: SendSmsInput): Promise<{ messageId: string | null }> {
    const c = this.mustContact(input.contactId);
    if (!c.phone) throw new Error(`HighLevel (test site): contact ${c.id} has no phone number`);
    const id = this.outbox.record({ itemId: claimBeingSentFor(), channel: 'sms', contactId: c.id, toAddress: c.phone, subject: null, body: input.message });
    return { messageId: `demo_msg_${id}` };
  }

  // ---- settlement e-signature, on our own signing page ----

  async requestSettlementSignature(req: SettlementRequest): Promise<SettlementDocumentRef> {
    if (!Number.isFinite(req.settlementAmount) || req.settlementAmount <= 0) {
      throw new Error(`HighLevel (test site) settlement for ${req.claimNumber}: invalid settlement amount`);
    }
    const c = this.mustContact(req.contactId);
    // As HighLevel: the document's merge fields come from the contact.
    await this.updateContactFields(c.id, {
      claim_number: req.claimNumber,
      settlement_amount: formatUsd(req.settlementAmount),
      portal_url: req.portalUrl,
    });
    const documentId = newDocumentId();
    // The email HighLevel sends with the document. No amount: that is only in
    // the document (the signing page) and on the claim page.
    const body = [
      `Hello ${req.claimantName || 'there'},`,
      `Home Delivery Claims has sent you a document to review and sign: the settlement agreement for claim ${req.claimNumber}.`,
      `Review and sign it here:\n${demoSignUrl(this.config.PUBLIC_BASE_URL, documentId)}`,
    ].join('\n\n');
    this.outbox.record({
      itemId: req.itemId,
      channel: 'document',
      contactId: c.id,
      toAddress: c.email ?? c.phone,
      subject: `Settlement agreement for claim ${req.claimNumber}`,
      body,
      document: { documentId, claimNumber: req.claimNumber, claimantName: req.claimantName, amount: req.settlementAmount },
    });
    return { documentId, referenceId: null };
  }

  // A declined document drops out of the list, as it does in HighLevel.
  async findSentDocuments(contactId: string, since: string, exclude: SettlementDocumentRef[] = []): Promise<SentDocument[]> {
    const known = new Set(exclude.flatMap((r) => [r.documentId, r.referenceId]).filter((v): v is string => !!v));
    return this.outbox
      .documentsFor(contactId, since)
      .filter((d) => d.status !== 'declined' && !known.has(d.documentId!))
      .map((d) => ({ documentId: d.documentId, referenceId: null, createdAt: d.createdAt, signUrl: demoSignUrl(this.config.PUBLIC_BASE_URL, d.documentId!) }));
  }

  async verifySignedDocument(ref: SettlementDocumentRef, contactId: string): Promise<SignedDocumentCheck> {
    const d = [ref.documentId, ref.referenceId].flatMap((id) => (id ? [this.outbox.document(id)] : [])).find((x) => x) ?? null;
    if (!d || d.status === 'declined') return notSigned('not_found');
    if (d.contactId !== contactId) return notSigned('wrong_signer');
    const signUrl = demoSignUrl(this.config.PUBLIC_BASE_URL, d.documentId!);
    if (d.status !== 'signed') return notSigned('not_completed', signUrl);
    return { signed: true, reason: null, signedAt: d.signedAt, signerIp: d.signerIp, documentName: 'Settlement agreement (test site)', signUrl };
  }
}
