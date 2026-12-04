import { createHash } from 'node:crypto';
import type { HighLevelEvent } from '../adapters/highlevel/types.js';
import type { MondayEvent } from '../adapters/monday/types.js';
import { claimNumberIndex, formatClaimNumber } from '../domain/claim-number.js';
import type { Claim, ClaimMessage, MessageChannel } from '../domain/types.js';
import { html, textToHtml, type Html } from '../web/html.js';
import { businessDate, idempotencyKeyFor, onceFor } from './claim-fields.js';
import { JOB, type CoreContext, type MessagingService, type Services } from './contracts.js';
import { stripEmailReply } from './email-reply.js';
import { ClaimantInputError } from './errors.js';
import { PermanentJobError } from './jobs.js';
import { alertTeam } from './team-alerts.js';

export { ClaimantInputError } from './errors.js';

// Two-way messages between the team (Monday updates) and the claimant (portal,
// email and SMS replies). Message bodies are never logged.

export const MAX_MESSAGE_CHARS = 5000;

// Carrier opt-out / opt-in keywords that HighLevel acts on (SMS only).
const OPT_OUT_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const OPT_IN_KEYWORDS = new Set(['START', 'UNSTOP', 'YES']);

const CHANNEL_LABEL: Record<MessageChannel, string> = { portal: 'claim page', sms: 'text', email: 'email', monday: 'Monday' };

const OPT_OUT_UPDATE = '<p>Claimant opted out of text messages; updates will go by email.</p>';

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Text after the claimant-message prefix, or null when the update is internal.
// Case-insensitive, tolerant of extra whitespace inside and after the prefix.
export function claimantMessageBody(text: string, prefix: string): string | null {
  const p = prefix.trim();
  if (!p) return null;
  const pattern = p.split(/\s+/).map(escapeRegExp).join('\\s+');
  // A prefix ending in a letter must end at a word boundary ("To claimant" ≠ "To claimants").
  const boundary = /\w$/.test(p) ? '(?!\\w)' : '';
  const t = text.trim();
  const m = new RegExp(`^${pattern}${boundary}`, 'i').exec(t);
  if (!m) return null;
  return t.slice(m[0].length).trim() || null;
}

// Normalises line endings and drops control characters other than tab/newline.
export const cleanMessageText = (s: string): string =>
  s
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();

// Whole-message SMS keyword: "stop", " Stop. " and "STOP!" all count.
const keywordOf = (body: string): string => body.trim().replace(/[.!?]+$/, '').trim().toUpperCase();

const isOpen = (c: Claim): boolean => c.statusKey !== 'closed' && c.statusKey !== 'denied';

// The claim whose number appears first in the text (ours, HDC-000123, or a
// retailer's), or null. A claim that took a retailer's number is still found by
// its own HDC number, which the claimant's first emails gave (and its replies quote).
function firstNamedClaim(claims: Claim[], text: string | null | undefined): Claim | null {
  let best: { claim: Claim; at: number } | null = null;
  for (const claim of claims) {
    for (const n of new Set([claim.claimNumber, formatClaimNumber(claim.seq)])) {
      const at = claimNumberIndex(text, n);
      if (at >= 0 && (!best || at < best.at)) best = { claim, at };
    }
  }
  return best?.claim ?? null;
}

type InboundEvent = Extract<HighLevelEvent, { kind: 'inbound_message' }>;

// Which of the contact's claims (newest first) an email or text is about: the
// first claim number it mentions that is one of them (our email subjects carry
// it, and replies quote our text), else the newest open claim, else the newest
// claim. `otherOpen` lists the contact's other open claims when the newest open
// one was only a guess.
export function routeInbound(
  claims: Claim[],
  event: Pick<InboundEvent, 'channel' | 'subject' | 'body'>,
): { claim: Claim; otherOpen: Claim[] } | null {
  if (!claims.length) return null;
  const texts = event.channel === 'email' ? [event.subject, stripEmailReply(event.body), event.body] : [event.body];
  for (const text of texts) {
    const named = firstNamedClaim(claims, text);
    if (named) return { claim: named, otherOpen: [] };
  }
  const open = claims.filter(isOpen);
  if (!open.length) return { claim: claims[0]!, otherOpen: [] };
  return { claim: open[0]!, otherOpen: open.slice(1) };
}

// Marks a claimant email/text that named no claim while the contact had other
// open claims, so its Monday post can say so.
const unroutedKey = (messageId: number): string => `claimant-msg:${messageId}:unrouted`;
// Marks an email/text that came from contact details the claim had before its
// email or phone was changed on the board.
const previousContactKey = (messageId: number): string => `claimant-msg:${messageId}:previous-contact`;

// HTML for the Monday update that carries a claimant's message.
export function claimantUpdateHtml(m: Pick<ClaimMessage, 'channel' | 'body'>): string {
  return `<p><strong>From claimant (${CHANNEL_LABEL[m.channel]}):</strong></p>\n${textToHtml(m.body).value}`;
}

export function createMessagingService(ctx: CoreContext, services: Services): MessagingService {
  const { board, config, db, repo, jobs, monday, log } = ctx;

  // Stores a claimant message and queues its Monday post in one transaction,
  // and counts it as the claimant's latest activity (services/no-response.ts).
  // Null when the HighLevel message id was already recorded.
  function recordFromClaimant(
    claim: Claim,
    channel: MessageChannel,
    body: string,
    highlevelMessageId: string | null,
    marks: { unrouted?: boolean; previousContact?: boolean } = {},
  ): ClaimMessage | null {
    return db.transaction(() => {
      const m = repo.addMessage({ itemId: claim.itemId, direction: 'from_claimant', channel, body, highlevelMessageId });
      if (m && marks.unrouted) repo.markEventProcessed(unroutedKey(m.id));
      if (m && marks.previousContact) repo.markEventProcessed(previousContactKey(m.id));
      if (m) jobs.enqueue(JOB.portalMessageToMonday, { messageId: m.id }, { dedupeKey: `claimant-msg:${m.id}` });
      if (m) repo.updateClaim(claim.itemId, { lastClaimantActivityAt: m.createdAt });
      return m;
    })();
  }

  // For an email/text that named no claim: tells the team which other open
  // claims the claimant has, since the message may be about one of those.
  function otherOpenClaimsNote(claim: Claim, m: ClaimMessage): string {
    if (!claim.highlevelContactId || !repo.isEventProcessed(unroutedKey(m.id))) return '';
    const others = repo.findClaimsByContact(claim.highlevelContactId).filter((c) => c.itemId !== claim.itemId && isOpen(c));
    if (!others.length) return '';
    const numbers = others.map((c) => c.claimNumber).join(', ');
    const what = CHANNEL_LABEL[m.channel];
    return html`\n<p><em>The claimant also has other open claims: ${numbers}. This ${what} did not name a claim, so it was filed on their newest open claim. If it is about another claim, please follow up there.</em></p>`
      .value;
  }

  // For an email/text from a claim's previous contact: the team should know.
  function previousContactNote(m: ClaimMessage): string {
    if (!repo.isEventProcessed(previousContactKey(m.id))) return '';
    return html`\n<p><em>This ${CHANNEL_LABEL[m.channel]} came from the email address or phone number this claim had before it was changed on the item. If those old details weren't the claimant's (a mistyped address, say), it may be from someone else.</em></p>`
      .value;
  }

  // Sends a team message to the claimant. Safe to repeat: the notifier skips
  // channels already sent for this event key.
  async function sendToClaimant(claim: Claim, m: ClaimMessage): Promise<void> {
    const doneKey = `msg:${m.mondayUpdateId}:done`;
    if (repo.isEventProcessed(doneKey)) return;
    const res = await services.notifier.notify(claim, 'new_message', { message: m.body }, { eventKey: `msg:${m.mondayUpdateId}` });
    if (!res.emailSent && !res.smsSent) log.warn({ itemId: claim.itemId, messageId: m.id }, 'team message stored but the claimant has no email or SMS');
    repo.markEventProcessed(doneKey);
  }

  // A team message on a claims-board item that intake hasn't handled yet (an item
  // from before go-live, a missed create_item, or intake still retrying): run
  // intake first, as status changes do. Throws while there is still no claim, so
  // the job retries instead of dropping the message.
  async function claimForUpdate(event: Extract<MondayEvent, { kind: 'update_created' }>): Promise<Claim | null> {
    const { itemId, updateId } = event;
    const cached = repo.getClaim(itemId);
    if (cached) return cached;
    if (event.boardId !== board.claimsBoardId) {
      log.info({ itemId, updateId }, 'messaging: update on an item that is not on the claims board, ignoring');
      return null;
    }
    await services.intake.handleItemCreated(itemId);
    const claim = repo.getClaim(itemId);
    if (!claim) throw new Error(`No claim for item ${itemId} yet; the team message will be retried`);
    return claim;
  }

  // A "To claimant:" message that can't go: not stored (so not on the claim page
  // either) and never sent later; the team is told on the item, once.
  async function holdTeamMessage(claim: Claim, updateId: string, body: string, why: Html): Promise<void> {
    const start = body.replace(/\s+/g, ' ').trim();
    const quote = start.length > 120 ? `${start.slice(0, 117)}...` : start;
    await onceFor(ctx, `msg:${updateId}:held`, (once) =>
      monday.createUpdate(claim.itemId, html`<p>Not sent to the claimant: ${why} Held back: the message "${quote}".</p>`.value, once),
    );
    log.info({ itemId: claim.itemId, updateId }, 'messaging: team message held back, not sent to the claimant');
  }

  async function handleMondayUpdate(event: Extract<MondayEvent, { kind: 'update_created' }>): Promise<void> {
    const { itemId, updateId } = event;
    const prior = repo.getMessageByMondayUpdateId(updateId);
    if (prior) {
      // Either our own post of a claimant message, or a redelivery / retry of a
      // team message already stored (finish sending it).
      const claim = repo.getClaim(itemId);
      if (claim && prior.itemId === itemId && prior.direction === 'to_claimant') await sendToClaimant(claim, prior);
      return;
    }

    let { textBody, creatorId } = event;
    if (!textBody.trim() || !creatorId) {
      const u = await monday.getUpdate(updateId);
      if (!u || (u.itemId && u.itemId !== itemId)) {
        log.warn({ itemId, updateId }, 'messaging: update not found on the item, ignoring');
        return;
      }
      textBody = u.textBody || textBody;
      creatorId = u.creatorId ?? creatorId;
    }
    // Our own posts (claimant messages, notes) must never echo back to the claimant.
    if (!creatorId || creatorId === config.MONDAY_INTEGRATION_USER_ID) return;

    const body = claimantMessageBody(cleanMessageText(textBody), board.claimantMessagePrefix);
    if (!body) return; // internal note: never sent, never stored

    const claim = await claimForUpdate(event);
    if (!claim) return;
    // Held back once is held back for good: a redelivery after No contact is
    // unticked doesn't send it.
    const heldKey = `msg:${updateId}:held`;
    if (repo.isEventProcessed(heldKey)) return;
    if (claim.noContact) return holdTeamMessage(claim, updateId, body, html`No contact is ticked. Untick it and post the message again to send it.`);
    // A claim the team opened hears from us first by its invitation.
    if (!(await services.intake.inviteFirst(itemId))) {
      return holdTeamMessage(
        claim,
        updateId,
        body,
        html`their invitation hasn't gone out yet (see the note on this item), and it must be the first thing they get from us. Post the message again once it has.`,
      );
    }
    const m = repo.addMessage({ itemId, direction: 'to_claimant', channel: 'monday', body, mondayUpdateId: updateId });
    if (!m) return;
    log.info({ itemId, updateId, messageId: m.id }, 'messaging: team message for the claimant');
    await sendToClaimant(claim, m);
  }

  function postFromPortal(claim: Claim, text: string): ClaimMessage {
    const body = typeof text === 'string' ? cleanMessageText(text) : '';
    if (!body) throw new ClaimantInputError('Please write a message before sending.', 'empty_message');
    if (body.length > MAX_MESSAGE_CHARS) {
      throw new ClaimantInputError(
        `Your message is too long. Please keep it under ${MAX_MESSAGE_CHARS.toLocaleString('en-US')} characters, or send it in two parts.`,
        'message_too_long',
      );
    }
    const m = recordFromClaimant(claim, 'portal', body, null);
    if (!m) throw new Error('Claimant message was not stored');
    log.info({ itemId: claim.itemId, messageId: m.id }, 'messaging: claimant wrote on the claim page');
    return m;
  }

  async function deliverPortalMessage(messageId: number): Promise<void> {
    const m = repo.getMessage(messageId);
    if (!m || m.direction !== 'from_claimant') {
      log.warn({ messageId }, 'messaging: no claimant message to deliver');
      return;
    }
    const claim = repo.getClaim(m.itemId);
    if (!claim) throw new PermanentJobError(`No claim for message ${messageId}`);
    if (!m.mondayUpdateId) {
      // Posted as the integration user, so the update_created webhook is ignored.
      // The key is the message's own (its time too: ids restart after a restore),
      // so a retry after a lost response doesn't post the message twice.
      const updateId = await monday.createUpdate(m.itemId, claimantUpdateHtml(m) + otherOpenClaimsNote(claim, m) + previousContactNote(m), {
        idempotencyKey: idempotencyKeyFor(`claimant-msg:${m.itemId}:${m.id}:${m.createdAt}`),
      });
      repo.setMessageMondayUpdateId(m.id, updateId);
      log.info({ itemId: m.itemId, messageId, updateId }, 'messaging: claimant message posted to Monday');
    }
    await alertTeam(ctx, claim, `claimant-msg:${m.id}`, `${claim.claimNumber}: new message from the claimant`);
  }

  // One reply per claim asked about (each open claim of the contact), each sent
  // only if that claim may be texted.
  async function replyWithStatus(claims: Claim[], messageId: string | null): Promise<void> {
    for (const claim of claims) {
      if (claim.noContact) {
        // Nothing automated goes to them, not even this; the team hears they asked.
        await onceFor(ctx, `inbound:${messageId ?? `${claim.itemId}:${businessDate(new Date().toISOString())}`}:status:${claim.itemId}:held`, (once) =>
          monday.createUpdate(
            claim.itemId,
            html`<p>Not sent to the claimant: No contact is ticked. Held back: the reply to their STATUS text, which asked for this claim's status.</p>`.value,
            once,
          ),
        );
        continue;
      }
      const send = async () => {
        const t = services.templates.get('status_reply');
        // Amounts and payment links never go by SMS.
        const vars = { ...services.templates.vars(claim), amountClaimed: '', settlementAmount: '', paymentFormUrl: '' };
        const sent = await services.notifier.sendSms(claim, services.templates.render(t.sms, vars));
        log.info({ itemId: claim.itemId, sent }, 'messaging: STATUS keyword reply');
      };
      if (messageId) await onceFor(ctx, `inbound:${messageId}:status:${claim.itemId}`, send);
      else await send();
    }
  }

  // STOP applies to the HighLevel contact, so to every claim it is linked to.
  // The team hears about each claim that changed; the "changed" marker is written
  // with the flag so a retry after a failed Monday post still posts it.
  async function setSmsOptOut(claims: Claim[], optedOut: boolean, eventId: string): Promise<void> {
    const changedKey = (itemId: string) => `sms-optout:${eventId}:${itemId}`;
    db.transaction(() => {
      for (const c of claims) {
        if (c.smsOptedOut === optedOut) continue;
        repo.updateClaim(c.itemId, { smsOptedOut: optedOut });
        if (optedOut) repo.markEventProcessed(changedKey(c.itemId));
      }
    })();
    log.info({ itemIds: claims.map((c) => c.itemId), optedOut }, 'messaging: SMS opt-out updated');
    if (!optedOut) return;
    for (const c of claims) {
      if (!repo.isEventProcessed(changedKey(c.itemId))) continue;
      await onceFor(ctx, `${changedKey(c.itemId)}:posted`, (once) => monday.createUpdate(c.itemId, OPT_OUT_UPDATE, once));
    }
  }

  // A reply from a contact no claim has any more: a claim whose email or phone
  // was changed on the board moves to another contact, and replies to what was
  // sent before can still come from the old one. Filed on that claim, with a
  // note for the team. Keywords (STOP, STATUS, ...) aren't acted on: they would
  // apply to the claim's new details.
  async function handleFromPreviousContact(event: InboundEvent): Promise<void> {
    const route = routeInbound(repo.findClaimsByPreviousContact(event.contactId), event);
    if (!route) {
      log.info({ contactId: event.contactId, channel: event.channel }, 'messaging: inbound message from a contact with no claim');
      return;
    }
    const { claim } = route;
    if (event.channel === 'sms') {
      const kw = keywordOf(event.body);
      if (kw === 'STATUS' || kw === 'HELP' || OPT_OUT_KEYWORDS.has(kw) || OPT_IN_KEYWORDS.has(kw)) {
        log.info({ itemId: claim.itemId }, "messaging: SMS keyword from a claim's previous contact, ignoring");
        return;
      }
    }
    const body = cleanMessageText(event.channel === 'email' ? stripEmailReply(event.body) : event.body);
    if (!body) return;
    const m = recordFromClaimant(claim, event.channel, body, event.messageId, { previousContact: true });
    if (!m) {
      log.info({ itemId: claim.itemId }, 'messaging: inbound message already recorded');
      return;
    }
    log.info({ itemId: claim.itemId, messageId: m.id, channel: event.channel }, "messaging: claimant replied from the claim's previous contact");
  }

  async function handleInbound(event: InboundEvent): Promise<void> {
    const claims = repo.findClaimsByContact(event.contactId);
    const route = routeInbound(claims, event);
    if (!route) return handleFromPreviousContact(event);
    const { claim, otherOpen } = route;

    if (event.channel === 'sms') {
      const kw = keywordOf(event.body);
      const eventId = event.messageId ?? createHash('sha256').update(`${event.contactId}\n${event.body}`).digest('hex').slice(0, 32);
      if (kw === 'STATUS') return replyWithStatus([claim, ...otherOpen], event.messageId);
      if (kw === 'HELP') return; // HighLevel / the carrier answer HELP
      if (OPT_OUT_KEYWORDS.has(kw)) return setSmsOptOut(claims, true, eventId);
      // "Yes" is usually an answer to the team, unless the contact is opted out.
      if (OPT_IN_KEYWORDS.has(kw) && (kw !== 'YES' || claims.some((c) => c.smsOptedOut))) {
        return setSmsOptOut(claims, false, eventId);
      }
    }

    const body = cleanMessageText(event.channel === 'email' ? stripEmailReply(event.body) : event.body);
    if (!body) return;
    const m = recordFromClaimant(claim, event.channel, body, event.messageId, { unrouted: otherOpen.length > 0 });
    if (!m) {
      log.info({ itemId: claim.itemId }, 'messaging: inbound message already recorded');
      return;
    }
    log.info(
      { itemId: claim.itemId, messageId: m.id, channel: event.channel, otherOpenClaims: otherOpen.length },
      'messaging: claimant replied',
    );
  }

  return { handleMondayUpdate, postFromPortal, deliverPortalMessage, handleInbound };
}
