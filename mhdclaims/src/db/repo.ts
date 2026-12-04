import type { Db } from './index.js';
import { nowIso } from './index.js';
import { claimSeqOf, formatClaimNumber, normaliseClaimNumber, validClaimNumber } from '../domain/claim-number.js';
import type {
  Claim,
  ClaimFile,
  ClaimMessage,
  FileSource,
  MessageChannel,
  MessageDirection,
  MessageTemplate,
  StatusKey,
  TemplateKey,
} from '../domain/types.js';

// Typed access to the cache tables. Services never write SQL directly.

interface ClaimRow {
  item_id: string;
  claim_number: string;
  seq: number;
  claimant_name: string;
  first_name: string;
  email: string | null;
  phone: string | null;
  sms_opt_in: number;
  sms_opted_out: number;
  status_key: string | null;
  status_label: string | null;
  amount_claimed: number | null;
  settlement_amount: number | null;
  highlevel_contact_id: string | null;
  token_version: number;
  token_hash: string;
  settlement_sent_at: string | null;
  settlement_document_id: string | null;
  settlement_reference_id: string | null;
  settlement_amount_sent: number | null;
  settlement_signed_at: string | null;
  settlement_attempt_at: string | null;
  settlement_attempt_amount: number | null;
  settlement_contact_id: string | null;
  settlement_attempt_contact_id: string | null;
  settlement_seen_at: string | null;
  settlement_checked_at: string | null;
  settlement_sign_url: string | null;
  payment_details_received_at: string | null;
  client_name: string | null;
  damage_type: string | null;
  awaiting_since: string | null;
  last_claimant_activity_at: string | null;
  no_response_reminded_at: string | null;
  closed_for_no_response_at: string | null;
  terms_accepted_at: string | null;
  no_contact: number;
  received_at: string;
  updated_at: string;
}

const toClaim = (r: ClaimRow): Claim => ({
  itemId: r.item_id,
  claimNumber: r.claim_number,
  seq: r.seq,
  claimantName: r.claimant_name,
  firstName: r.first_name,
  email: r.email,
  phone: r.phone,
  smsOptIn: r.sms_opt_in === 1,
  smsOptedOut: r.sms_opted_out === 1,
  statusKey: r.status_key as StatusKey | null,
  statusLabel: r.status_label,
  amountClaimed: r.amount_claimed,
  settlementAmount: r.settlement_amount,
  highlevelContactId: r.highlevel_contact_id,
  tokenVersion: r.token_version,
  settlementSentAt: r.settlement_sent_at,
  settlementAmountSent: r.settlement_amount_sent,
  settlementSignedAt: r.settlement_signed_at,
  settlementAttemptAt: r.settlement_attempt_at,
  settlementAttemptAmount: r.settlement_attempt_amount,
  settlementContactId: r.settlement_contact_id,
  settlementAttemptContactId: r.settlement_attempt_contact_id,
  settlementSeenAt: r.settlement_seen_at,
  settlementSignUrl: r.settlement_sign_url,
  paymentDetailsReceivedAt: r.payment_details_received_at,
  clientName: r.client_name,
  damageType: r.damage_type,
  awaitingSince: r.awaiting_since,
  lastClaimantActivityAt: r.last_claimant_activity_at,
  noResponseRemindedAt: r.no_response_reminded_at,
  closedForNoResponseAt: r.closed_for_no_response_at,
  termsAcceptedAt: r.terms_accepted_at,
  noContact: r.no_contact === 1,
  receivedAt: r.received_at,
  updatedAt: r.updated_at,
});

export interface NewClaim {
  itemId: string;
  claimantName: string;
  firstName: string;
  email: string | null;
  phone: string | null;
  smsOptIn: boolean;
  statusKey: StatusKey | null;
  statusLabel: string | null;
  amountClaimed: number | null;
  receivedAt: string;
  // The claim number already on the item, if any: a retailer's number the team
  // typed, or ours on an item taken in again after a restore. Kept when it is
  // valid and no other claim has it.
  claimNumber?: string | null;
  clientName?: string | null;
  damageType?: string | null;
}

export type ClaimPatch = Partial<{
  claimantName: string;
  firstName: string;
  email: string | null;
  phone: string | null;
  smsOptIn: boolean;
  smsOptedOut: boolean;
  statusKey: StatusKey | null;
  statusLabel: string | null;
  amountClaimed: number | null;
  settlementAmount: number | null;
  highlevelContactId: string | null;
  tokenVersion: number;
  tokenHash: string;
  settlementSentAt: string | null;
  settlementDocumentId: string | null;
  settlementReferenceId: string | null;
  settlementAmountSent: number | null;
  settlementSignedAt: string | null;
  settlementAttemptAt: string | null;
  settlementAttemptAmount: number | null;
  settlementContactId: string | null;
  settlementAttemptContactId: string | null;
  settlementSeenAt: string | null;
  settlementSignUrl: string | null;
  paymentDetailsReceivedAt: string | null;
  clientName: string | null;
  damageType: string | null;
  awaitingSince: string | null;
  lastClaimantActivityAt: string | null;
  noResponseRemindedAt: string | null;
  closedForNoResponseAt: string | null;
  termsAcceptedAt: string | null;
  noContact: boolean;
}>;

const PATCH_COLUMNS: Record<keyof ClaimPatch, string> = {
  claimantName: 'claimant_name',
  firstName: 'first_name',
  email: 'email',
  phone: 'phone',
  smsOptIn: 'sms_opt_in',
  smsOptedOut: 'sms_opted_out',
  statusKey: 'status_key',
  statusLabel: 'status_label',
  amountClaimed: 'amount_claimed',
  settlementAmount: 'settlement_amount',
  highlevelContactId: 'highlevel_contact_id',
  tokenVersion: 'token_version',
  tokenHash: 'token_hash',
  settlementSentAt: 'settlement_sent_at',
  settlementDocumentId: 'settlement_document_id',
  settlementReferenceId: 'settlement_reference_id',
  settlementAmountSent: 'settlement_amount_sent',
  settlementSignedAt: 'settlement_signed_at',
  settlementAttemptAt: 'settlement_attempt_at',
  settlementAttemptAmount: 'settlement_attempt_amount',
  settlementContactId: 'settlement_contact_id',
  settlementAttemptContactId: 'settlement_attempt_contact_id',
  settlementSeenAt: 'settlement_seen_at',
  settlementSignUrl: 'settlement_sign_url',
  paymentDetailsReceivedAt: 'payment_details_received_at',
  clientName: 'client_name',
  damageType: 'damage_type',
  awaitingSince: 'awaiting_since',
  lastClaimantActivityAt: 'last_claimant_activity_at',
  noResponseRemindedAt: 'no_response_reminded_at',
  closedForNoResponseAt: 'closed_for_no_response_at',
  termsAcceptedAt: 'terms_accepted_at',
  noContact: 'no_contact',
};

export { claimSeqOf, formatClaimNumber, normaliseClaimNumber, validClaimNumber } from '../domain/claim-number.js';

export class Repo {
  constructor(readonly db: Db) {}

  // --- claims ---

  getClaim(itemId: string): Claim | null {
    const r = this.db.prepare('SELECT * FROM claims WHERE item_id = ?').get(itemId) as ClaimRow | undefined;
    return r ? toClaim(r) : null;
  }

  // Claim numbers are stored normalised (domain/claim-number.ts), so any spacing
  // or letter case finds the claim. One of our HDC numbers that no claim goes by
  // finds the claim with that sequence number: the claimant's first emails gave
  // it before the team switched the claim to the retailer's number, and they
  // may still use it.
  getClaimByNumber(claimNumber: string): Claim | null {
    const n = normaliseClaimNumber(claimNumber);
    const r = this.db.prepare('SELECT * FROM claims WHERE claim_number = ?').get(n) as ClaimRow | undefined;
    if (r) return toClaim(r);
    const seq = claimSeqOf(n);
    const bySeq = seq === null ? undefined : (this.db.prepare('SELECT * FROM claims WHERE seq = ?').get(seq) as ClaimRow | undefined);
    return bySeq ? toClaim(bySeq) : null;
  }

  // The claim (other than exceptItemId) that has this number, or whose own
  // sequence number it is (HDC-000123 is reserved for the claim given seq 123
  // even after that claim took a retailer's number). Null when it is free.
  claimHoldingNumber(claimNumber: string, exceptItemId: string | null = null): Claim | null {
    const n = normaliseClaimNumber(claimNumber);
    const seq = claimSeqOf(n);
    const r = this.db
      .prepare('SELECT * FROM claims WHERE (claim_number = ? OR seq = ?) AND item_id IS NOT ? LIMIT 1')
      .get(n, seq ?? -1, exceptItemId) as ClaimRow | undefined;
    return r ? toClaim(r) : null;
  }

  // Gives the claim a number the team typed on the board. 'taken' when another
  // claim has it (or it is another claim's own HDC number). Of our own HDC
  // numbers only the claim's own is accepted ('invalid' otherwise): one that
  // was never handed out would move the sequence past it for good (a typo of
  // HDC-1000152 for HDC-000152 would number every later claim from there).
  // Intake still keeps any free HDC number an item arrives with (createClaim),
  // for items taken in again after a restore.
  renumberClaim(itemId: string, claimNumber: string): 'changed' | 'taken' | 'invalid' {
    const n = validClaimNumber(claimNumber);
    if (!n) return 'invalid';
    return this.db.transaction(() => {
      const seq = claimSeqOf(n);
      if (seq !== null && seq !== this.getClaim(itemId)?.seq) return 'invalid' as const;
      if (this.claimHoldingNumber(n, itemId)) return 'taken' as const;
      this.db.prepare('UPDATE claims SET claim_number = ?, updated_at = ? WHERE item_id = ?').run(n, nowIso(), itemId);
      return 'changed' as const;
    })();
  }

  getClaimByTokenHash(tokenHash: string): Claim | null {
    const r = this.db.prepare('SELECT * FROM claims WHERE token_hash = ?').get(tokenHash) as ClaimRow | undefined;
    return r ? toClaim(r) : null;
  }

  getSettlementRefs(itemId: string): { documentId: string | null; referenceId: string | null } {
    const r = this.db
      .prepare('SELECT settlement_document_id d, settlement_reference_id r FROM claims WHERE item_id = ?')
      .get(itemId) as { d: string | null; r: string | null } | undefined;
    return { documentId: r?.d ?? null, referenceId: r?.r ?? null };
  }

  getClaimBySettlementDocument(documentId: string): Claim | null {
    const r = this.db
      .prepare('SELECT * FROM claims WHERE settlement_document_id = ? OR settlement_reference_id = ?')
      .get(documentId, documentId) as ClaimRow | undefined;
    return r ? toClaim(r) : null;
  }

  // Settlement sent but not yet signed, for the reconciliation poller.
  listClaimsAwaitingSignature(): Claim[] {
    const rows = this.db
      .prepare('SELECT * FROM claims WHERE settlement_sent_at IS NOT NULL AND settlement_signed_at IS NULL')
      .all() as ClaimRow[];
    return rows.map(toClaim);
  }

  // Most recently received first.
  findClaimsByEmail(email: string): Claim[] {
    const rows = this.db
      .prepare('SELECT * FROM claims WHERE lower(email) = lower(?) ORDER BY received_at DESC')
      .all(email.trim()) as ClaimRow[];
    return rows.map(toClaim);
  }

  // Most recently received first.
  findClaimsByContact(contactId: string): Claim[] {
    const rows = this.db
      .prepare('SELECT * FROM claims WHERE highlevel_contact_id = ? ORDER BY received_at DESC')
      .all(contactId) as ClaimRow[];
    return rows.map(toClaim);
  }

  // Claims whose own contact this is, or whose settlement document (or send of
  // unknown outcome) went to it. Most recently received first.
  findClaimsUsingContact(contactId: string): Claim[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM claims
         WHERE highlevel_contact_id = ? OR settlement_contact_id = ? OR settlement_attempt_contact_id = ?
         ORDER BY received_at DESC`,
      )
      .all(contactId, contactId, contactId) as ClaimRow[];
    return rows.map(toClaim);
  }

  // Points the claim at a HighLevel contact, remembering the one it replaces.
  setHighlevelContact(itemId: string, contactId: string): void {
    this.db.transaction(() => {
      const before = this.getClaim(itemId)?.highlevelContactId ?? null;
      if (before === contactId) return;
      if (before) {
        this.db
          .prepare('INSERT OR IGNORE INTO claim_previous_contacts (item_id, contact_id, created_at) VALUES (?, ?, ?)')
          .run(itemId, before, nowIso());
      }
      this.updateClaim(itemId, { highlevelContactId: contactId });
    })();
  }

  // Claims that used this contact before and have another one now, most recently received first.
  findClaimsByPreviousContact(contactId: string): Claim[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM claims c JOIN claim_previous_contacts p ON p.item_id = c.item_id
         WHERE p.contact_id = ? AND c.highlevel_contact_id IS NOT ?
         ORDER BY c.received_at DESC`,
      )
      .all(contactId, contactId) as ClaimRow[];
    return rows.map(toClaim);
  }

  // Allocates the next claim number and inserts the claim atomically. If the item
  // already has a claim (webhook redelivered), returns the existing one unchanged.
  createClaim(input: NewClaim, tokenHashFor: (itemId: string, tokenVersion: number) => string): { claim: Claim; created: boolean } {
    return this.db.transaction(() => {
      const existing = this.getClaim(input.itemId);
      if (existing) return { claim: existing, created: false };
      // Every claim gets its own sequence number. An item that already carries
      // one of our numbers (its claim was lost in a restore) keeps it, and the
      // sequence moves past it so it is never handed out again. An item carrying
      // a retailer's number keeps that as its claim number. Otherwise (none,
      // invalid, or another claim's) the claim is numbered from the sequence.
      const typed = validClaimNumber(input.claimNumber);
      const free = typed && !this.claimHoldingNumber(typed) ? typed : null;
      const kept = claimSeqOf(free);
      let seq: number;
      let claimNumber: string;
      if (kept !== null) {
        seq = kept;
        claimNumber = formatClaimNumber(seq);
        this.db.prepare('UPDATE claim_number_seq SET last = MAX(last, ?) WHERE id = 1').run(seq);
      } else {
        seq = (this.db.prepare('UPDATE claim_number_seq SET last = last + 1 WHERE id = 1 RETURNING last').get() as { last: number }).last;
        claimNumber = free ?? formatClaimNumber(seq);
      }
      const now = nowIso();
      this.db
        .prepare(
          `INSERT INTO claims (item_id, claim_number, seq, claimant_name, first_name, email, phone, sms_opt_in,
             status_key, status_label, amount_claimed, client_name, damage_type, token_version, token_hash, received_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          input.itemId,
          claimNumber,
          seq,
          input.claimantName,
          input.firstName,
          input.email,
          input.phone,
          input.smsOptIn ? 1 : 0,
          input.statusKey,
          input.statusLabel,
          input.amountClaimed,
          input.clientName ?? null,
          input.damageType ?? null,
          tokenHashFor(input.itemId, 1),
          input.receivedAt,
          now,
        );
      return { claim: this.getClaim(input.itemId)!, created: true };
    })();
  }

  // Replaces the claim's private link: bumps tokenVersion, stores the new link's
  // hash and forgets every trusted browser, atomically.
  rotatePortalToken(itemId: string, tokenHashFor: (itemId: string, tokenVersion: number) => string): Claim | null {
    return this.db.transaction(() => {
      const c = this.getClaim(itemId);
      if (!c) return null;
      const tokenVersion = c.tokenVersion + 1;
      this.db.prepare('DELETE FROM devices WHERE item_id = ?').run(itemId);
      return this.updateClaim(itemId, { tokenVersion, tokenHash: tokenHashFor(itemId, tokenVersion) });
    })();
  }

  updateClaim(itemId: string, patch: ClaimPatch): Claim | null {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch) as Array<[keyof ClaimPatch, unknown]>) {
      if (v === undefined) continue;
      sets.push(`${PATCH_COLUMNS[k]} = ?`);
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      vals.push(nowIso(), itemId);
      this.db.prepare(`UPDATE claims SET ${sets.join(', ')} WHERE item_id = ?`).run(...vals);
    }
    return this.getClaim(itemId);
  }

  // --- messages ---

  // Returns null when the message was already recorded (same Monday update or
  // HighLevel message id), so callers can skip re-sending.
  addMessage(m: {
    itemId: string;
    direction: MessageDirection;
    channel: MessageChannel;
    body: string;
    mondayUpdateId?: string | null;
    highlevelMessageId?: string | null;
    createdAt?: string;
  }): ClaimMessage | null {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages (item_id, direction, channel, body, monday_update_id, highlevel_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.itemId, m.direction, m.channel, m.body, m.mondayUpdateId ?? null, m.highlevelMessageId ?? null, m.createdAt ?? nowIso());
    if (res.changes === 0) return null;
    return this.getMessage(Number(res.lastInsertRowid));
  }

  setMessageMondayUpdateId(id: number, mondayUpdateId: string): void {
    this.db.prepare('UPDATE messages SET monday_update_id = ? WHERE id = ?').run(mondayUpdateId, id);
  }

  getMessage(id: number): ClaimMessage | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toMessage(r) : null;
  }

  getMessageByMondayUpdateId(mondayUpdateId: string): ClaimMessage | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE monday_update_id = ?').get(mondayUpdateId) as
      | Record<string, unknown>
      | undefined;
    return r ? toMessage(r) : null;
  }

  listMessages(itemId: string): ClaimMessage[] {
    const rows = this.db.prepare('SELECT * FROM messages WHERE item_id = ? ORDER BY id').all(itemId) as Array<
      Record<string, unknown>
    >;
    return rows.map(toMessage);
  }

  // --- files ---

  addFile(f: {
    itemId: string;
    source: FileSource;
    columnId: string | null;
    mondayAssetId: string | null;
    name: string;
    mimeType: string;
    sizeBytes: number;
    storageKey: string;
  }): ClaimFile | null {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO files (item_id, source, column_id, monday_asset_id, name, mime_type, size_bytes, storage_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(f.itemId, f.source, f.columnId, f.mondayAssetId, f.name, f.mimeType, f.sizeBytes, f.storageKey, nowIso());
    if (res.changes === 0) return null;
    return this.getFile(Number(res.lastInsertRowid));
  }

  setFileMondayAsset(id: number, columnId: string, mondayAssetId: string): void {
    this.db.prepare('UPDATE files SET column_id = ?, monday_asset_id = ? WHERE id = ?').run(columnId, mondayAssetId, id);
  }

  getFile(id: number): ClaimFile | null {
    const r = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toFile(r) : null;
  }

  listFiles(itemId: string): ClaimFile[] {
    const rows = this.db.prepare('SELECT * FROM files WHERE item_id = ? ORDER BY id').all(itemId) as Array<
      Record<string, unknown>
    >;
    return rows.map(toFile);
  }

  deleteFile(id: number): void {
    this.db.prepare('DELETE FROM files WHERE id = ?').run(id);
  }

  // --- templates (overrides only; defaults live in services/templates.ts) ---

  getTemplateOverride(key: TemplateKey): MessageTemplate | null {
    const r = this.db.prepare('SELECT * FROM templates WHERE key = ?').get(key) as Record<string, string> | undefined;
    return r
      ? {
          key: r.key as TemplateKey,
          emailSubject: r.email_subject!,
          emailBody: r.email_body!,
          sms: r.sms!,
          portalText: r.portal_text!,
        }
      : null;
  }

  saveTemplate(t: MessageTemplate, updatedBy: string): void {
    this.db
      .prepare(
        `INSERT INTO templates (key, email_subject, email_body, sms, portal_text, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET email_subject = excluded.email_subject, email_body = excluded.email_body,
           sms = excluded.sms, portal_text = excluded.portal_text, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(t.key, t.emailSubject, t.emailBody, t.sms, t.portalText, nowIso(), updatedBy);
  }

  deleteTemplateOverride(key: TemplateKey): void {
    this.db.prepare('DELETE FROM templates WHERE key = ?').run(key);
  }

  // --- idempotency ---

  // Read-only check, for "do X once" steps that must record the key only after X succeeds.
  isEventProcessed(eventKey: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM processed_events WHERE event_key = ?').get(eventKey);
  }

  // True the first time a key is seen, false on every repeat.
  markEventProcessed(eventKey: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO processed_events (event_key, created_at) VALUES (?, ?)').run(eventKey, nowIso())
      .changes === 1;
  }

  // Removes one key, for the few that record work still to do rather than work
  // done (e.g. intake's pending contact re-sync after a renumbering). Never for
  // a key that stops something being sent twice.
  forgetEvent(eventKey: string): void {
    this.db.prepare('DELETE FROM processed_events WHERE event_key = ?').run(eventKey);
  }

  // Claims with this (E.164) phone, most recently received first.
  findClaimsByPhone(phone: string): Claim[] {
    const rows = this.db
      .prepare('SELECT * FROM claims WHERE phone = ? ORDER BY received_at DESC')
      .all(phone.trim()) as ClaimRow[];
    return rows.map(toClaim);
  }

  // Forgets every browser trusted for the claim (they proved they could read an
  // email address the claim no longer has). The link itself keeps working.
  deleteDevices(itemId: string): number {
    return this.db.prepare('DELETE FROM devices WHERE item_id = ?').run(itemId).changes;
  }

  // Login codes not used yet stop working (they were emailed to an address the
  // claim no longer has). Kept, marked used, so they still count toward the limits.
  retireLoginCodes(itemId: string): number {
    return this.db.prepare('UPDATE login_codes SET used_at = ? WHERE item_id = ? AND used_at IS NULL').run(nowIso(), itemId).changes;
  }

  // How many files the claimant has on the claim (portal uploads and claimant
  // file columns) and their total size, for the per-claim upload allowance.
  claimantFileTotals(itemId: string): { count: number; bytes: number } {
    const r = this.db
      .prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM files WHERE item_id = ? AND source = 'claimant'")
      .get(itemId) as { count: number; bytes: number };
    return { count: r.count, bytes: r.bytes };
  }

  // Messages on the claim from this direction and channel since the given ISO time.
  countMessagesSince(itemId: string, direction: MessageDirection, channel: MessageChannel, sinceIso: string): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE item_id = ? AND direction = ? AND channel = ? AND created_at >= ?')
      .get(itemId, direction, channel, sinceIso) as { n: number };
    return r.n;
  }

  // Processed-event keys that start with prefix, oldest first.
  eventKeysWithPrefix(prefix: string): string[] {
    const rows = this.db
      .prepare('SELECT event_key FROM processed_events WHERE substr(event_key, 1, ?) = ? ORDER BY created_at, rowid')
      .all(prefix.length, prefix) as Array<{ event_key: string }>;
    return rows.map((r) => r.event_key);
  }

  // Retention: deletes processed-event keys that start with prefix and were
  // recorded before beforeIso. Returns how many. Only for keys that are safe to
  // forget (webhook delivery ids); see pruneOldRecords in services/jobs.ts.
  deleteProcessedEventsBefore(prefix: string, beforeIso: string): number {
    if (!prefix) throw new Error('deleteProcessedEventsBefore needs a key prefix');
    return this.db
      .prepare('DELETE FROM processed_events WHERE substr(event_key, 1, ?) = ? AND created_at < ?')
      .run(prefix.length, prefix, beforeIso).changes;
  }

  // Settlements the poller still has to look at: sent (or a send of unknown
  // outcome) and not signed. Least recently checked first, then oldest sent, so
  // a capped run still reaches every claim in turn.
  listSettlementsToCheck(limit: number): Claim[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM claims
         WHERE settlement_signed_at IS NULL AND (settlement_sent_at IS NOT NULL OR settlement_attempt_at IS NOT NULL)
         ORDER BY settlement_checked_at IS NOT NULL, settlement_checked_at,
                  COALESCE(settlement_sent_at, settlement_attempt_at), item_id
         LIMIT ?`,
      )
      .all(limit) as ClaimRow[];
    return rows.map(toClaim);
  }

  // Poller bookkeeping: when the claim's settlement was last checked, and when its
  // document was last found in HighLevel. Not a change to the claim, so
  // updated_at stays as it was.
  markSettlementChecked(itemId: string, o: { checkedAt?: string; seenAt?: string }): void {
    if (o.checkedAt) this.db.prepare('UPDATE claims SET settlement_checked_at = ? WHERE item_id = ?').run(o.checkedAt, itemId);
    if (o.seenAt) this.db.prepare('UPDATE claims SET settlement_seen_at = ? WHERE item_id = ?').run(o.seenAt, itemId);
  }
}

const toMessage =(r: Record<string, unknown>): ClaimMessage => ({
  id: r.id as number,
  itemId: r.item_id as string,
  direction: r.direction as MessageDirection,
  channel: r.channel as MessageChannel,
  body: r.body as string,
  mondayUpdateId: (r.monday_update_id as string | null) ?? null,
  highlevelMessageId: (r.highlevel_message_id as string | null) ?? null,
  createdAt: r.created_at as string,
});

const toFile = (r: Record<string, unknown>): ClaimFile => ({
  id: r.id as number,
  itemId: r.item_id as string,
  source: r.source as FileSource,
  columnId: (r.column_id as string | null) ?? null,
  mondayAssetId: (r.monday_asset_id as string | null) ?? null,
  name: r.name as string,
  mimeType: r.mime_type as string,
  sizeBytes: r.size_bytes as number,
  storageKey: r.storage_key as string,
  createdAt: r.created_at as string,
});
