import { createHash } from 'node:crypto';
import type { MondayItem } from '../adapters/monday/types.js';
import { statusKeyForLabel } from '../board-config.js';
import { nowIso } from '../db/index.js';
import type { ClaimPatch } from '../db/repo.js';
import { normaliseClaimNumber, validClaimNumber } from '../domain/claim-number.js';
import type { Claim } from '../domain/types.js';
import { html, type Html } from '../web/html.js';
import { addSystemMessageOnce, businessDate, claimColumnIds, onceFor, readClaimFields, type ClaimFields } from './claim-fields.js';
import { JOB, type CoreContext, type IntakeService, type Services } from './contracts.js';
import { ContactConflictError } from './notifier.js';

// WorkForm files (and, per community reports, sometimes form answers) can land
// after create_item fires, so files are re-synced and missing contact details
// re-checked a little later.
const FILE_SYNC_DELAYS_MS = [30_000, 180_000];
const CONTACT_RECHECK_DELAY_MS = 120_000;

// For one-time note keys, so typed values don't end up in processed_events as is.
const keyHash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
const sameText = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === (b ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function createIntakeService(ctx: CoreContext, services: Services): IntakeService {
  const { board, config, db, repo, monday, jobs, log } = ctx;
  const cols = board.columns;

  const fetchItem = (itemId: string): Promise<MondayItem | null> => monday.getItem(itemId, claimColumnIds(board));

  // Cached fields from the board. An unmapped (internal) status label never
  // replaces the claimant-facing status the portal shows.
  function patchFromFields(f: ClaimFields): ClaimPatch {
    const statusKey = statusKeyForLabel(board, f.statusLabel);
    return {
      claimantName: f.name,
      firstName: f.firstName,
      email: f.email,
      phone: f.phone,
      smsOptIn: f.smsOptIn,
      amountClaimed: f.amountClaimed,
      settlementAmount: f.settlementAmount,
      clientName: f.clientName,
      damageType: f.damageType,
      ...(statusKey ? { statusKey, statusLabel: f.statusLabel } : {}),
    };
  }

  const receivedAtOf = (item: MondayItem): string => {
    const t = new Date(item.createdAt).getTime();
    return Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : nowIso();
  };

  // The board shows the claim number as typed ("abc 123"); it is the claim's
  // when it reads the same once normalised.
  const showsClaimNumber = (claim: Claim, f: ClaimFields): boolean => normaliseClaimNumber(f.claimNumber) === claim.claimNumber;

  async function writeBack(claim: Claim, f: ClaimFields): Promise<void> {
    const values: Record<string, unknown> = {};
    if (!showsClaimNumber(claim, f)) values[cols.claimNumber] = claim.claimNumber;
    // The date the claimant is told (and the portal shows), not the UTC date.
    const date = businessDate(claim.receivedAt);
    if (cols.dateReceived && f.dateReceived !== date) values[cols.dateReceived] = { date };
    if (cols.portalLink) {
      const link = services.tokens.portalUrl(claim);
      if (f.portalLink !== link) values[cols.portalLink] = link;
    }
    if (Object.keys(values).length) await monday.changeColumnValues(board.claimsBoardId, claim.itemId, values);
  }

  // Set once the claimant has been sent the confirmation (or the team told there's
  // no way to reach them, or, for a claim the team opened, its invitation is
  // scheduled). Claims from before this key existed count as done once either
  // of the first two happened.
  const doneKey = (itemId: string): string => `intake-done:${itemId}`;
  const intakeDone = (itemId: string): boolean =>
    [doneKey(itemId), `sent:confirmation:${itemId}:email`, `sent:confirmation:${itemId}:sms`, `intake-unreachable:${itemId}`].some((k) =>
      repo.isEventProcessed(k),
    );

  // Caches the board's fields. A changed email forgets the browsers trusted for
  // the claim, and retires the login codes not used yet: they proved (or would
  // prove) they could read the old address, not the new one.
  function applyFields(before: Claim, f: ClaimFields): { claim: Claim; contactChanged: boolean; formerPhone: string | null } {
    const emailChanged = (before.email?.trim().toLowerCase() || null) !== (f.email?.trim().toLowerCase() || null);
    const phoneChanged = (before.phone || null) !== (f.phone || null);
    const claim = db.transaction(() => {
      const updated = repo.updateClaim(before.itemId, patchFromFields(f)) ?? before;
      if (emailChanged && repo.deleteDevices(before.itemId) + repo.retireLoginCodes(before.itemId) > 0) {
        log.info({ itemId: before.itemId }, 'intake: claim email changed; trusted browsers must verify again');
      }
      return updated;
    })();
    return { claim, contactChanged: emailChanged || phoneChanged, formerPhone: phoneChanged ? before.phone || null : null };
  }

  // False when no HighLevel contact can safely be used (the notifier has told the team).
  async function contactReady(claim: Claim, formerPhone: string | null = null): Promise<boolean> {
    try {
      await services.notifier.ensureContact(claim, { formerPhone });
      return true;
    } catch (err) {
      if (err instanceof ContactConflictError) return false;
      throw err;
    }
  }

  // --- claim numbers ---

  const adoptedNote = (claim: Claim, to: string): Html => {
    // The payment form link carries a signature of the claim number (payment.ts).
    const paymentLinkOut = !!claim.settlementSignedAt && !claim.paymentDetailsReceivedAt;
    return html`<p>Claim number changed to ${to}.</p>${
      paymentLinkOut
        ? html`\n<p>The payment form link emailed before this change won't verify any more. The claimant should use the one on their claim page.</p>`
        : ''
    }`;
  };

  const refusedNote = (typed: string, claim: Claim, holder: Claim | null): Html =>
    holder
      ? html`<p>The claim number "${typed}" is already used by another claim (Monday item ${holder.itemId}), so this claim keeps ${claim.claimNumber}, which has been put back in the column. If two retailers use the same number, add something to tell them apart, e.g. a prefix.</p>`
      : html`<p>The claim number "${typed}" can't be used, so this claim keeps ${claim.claimNumber}, which has been put back in the column. A claim number is 2 to 40 letters, numbers, spaces and - _ / . # characters; ours look like HDC-000123.</p>`;

  // A number the team typed into the Claim # column (often the retailer's, a
  // minute after the item was created and numbered by us) is adopted when it is
  // valid and no other claim has it: one update on the item says so, and the
  // HighLevel contact gets the new number. Otherwise the team is told why, once
  // per value, and our number goes back on the board (writeBack /
  // writeClaimNumber). Our own write-back fires the column's webhook too; it
  // then reads the same as the claim and nothing happens.
  async function adoptTypedNumber(claim: Claim, f: ClaimFields): Promise<Claim> {
    const typed = normaliseClaimNumber(f.claimNumber);
    if (!typed || typed === claim.claimNumber) return claim;
    const itemId = claim.itemId;
    const valid = validClaimNumber(typed);
    if (valid && !repo.claimHoldingNumber(valid, itemId)) {
      const from = claim.claimNumber;
      // Posted first: a retry after the renumbering finds nothing to do and would never post it.
      await onceFor(ctx, `claim-number-changed:${itemId}:${keyHash(`${from}>${valid}`)}`, (once) =>
        monday.createUpdate(itemId, adoptedNote(claim, valid).value, once),
      );
      if (repo.renumberClaim(itemId, valid) === 'changed') {
        log.info({ itemId }, 'intake: adopted the claim number typed on the board');
        const renumbered = repo.getClaim(itemId) ?? claim;
        // The contact's claim_number field feeds HighLevel merge fields and the
        // settlement workflows' webhooks. Before intake is done, it does this itself.
        if (intakeDone(itemId) && renumbered.highlevelContactId) await contactReady(renumbered);
        return renumbered;
      }
    }
    await onceFor(ctx, `claim-number-refused:${itemId}:${keyHash(typed)}`, (once) =>
      monday.createUpdate(itemId, refusedNote(typed, claim, valid ? repo.claimHoldingNumber(valid, itemId) : null).value, once),
    );
    return claim;
  }

  // After intake: the column was cleared, or holds a number we couldn't use.
  async function writeClaimNumber(claim: Claim, f: ClaimFields): Promise<void> {
    if (showsClaimNumber(claim, f)) return;
    await monday.changeColumnValues(board.claimsBoardId, claim.itemId, { [cols.claimNumber]: claim.claimNumber });
  }

  // --- confirmation, or the invitation for claims the team opens ---

  // With columns.source configured, only items the claim form made (Source is
  // claimForm.sourceValue) get the form's confirmation. Any other new item was
  // opened by the team for a claimant who hasn't heard from us yet.
  const fromClaimForm = (f: ClaimFields): boolean => !cols.source || sameText(f.source, board.claimForm.sourceValue);
  const openedKey = (itemId: string): string => `opened-by-team:${itemId}`;
  const inviteDueKey = (itemId: string): string => `invite-due:${itemId}`;
  const inviteDoneKey = (itemId: string): string => `invite-done:${itemId}`;
  const openedByTeam = (itemId: string): boolean => repo.isEventProcessed(openedKey(itemId));

  // The confirmation, through a contact that is the claim's own. 'unreachable':
  // no email, and no texts allowed either.
  async function sendConfirmation(claim: Claim): Promise<'sent' | 'conflict' | 'unreachable'> {
    if (claim.email || claim.phone) {
      // On a conflict the team has been told; the confirmation goes out on a
      // later run once the details are fixed.
      if (!(await contactReady(claim))) return 'conflict';
      claim = repo.getClaim(claim.itemId) ?? claim;
    }
    const reachable = !!claim.email || (!!claim.phone && claim.smsOptIn && !claim.smsOptedOut && config.SMS_ENABLED);
    if (!reachable) return 'unreachable';
    try {
      await services.notifier.notify(claim, 'confirmation', {}, { eventKey: `confirmation:${claim.itemId}` });
    } catch (err) {
      if (err instanceof ContactConflictError) return 'conflict';
      throw err;
    }
    return 'sent';
  }

  const tellUnreachable = async (claim: Claim): Promise<void> => {
    const note = claim.phone
      ? 'No email on this claim, and SMS is off or the claimant did not opt in — claimant was not notified.'
      : 'No email or phone on this claim — claimant was not notified.';
    await onceFor(ctx, `intake-unreachable:${claim.itemId}`, (once) => monday.createUpdate(claim.itemId, html`<p>${note}</p>`.value, once));
  };

  // Write-back, contact and confirmation. Each step is idempotent, so a retry or
  // a later refresh picks up wherever an earlier run stopped.
  async function finishIntake(claim: Claim, f: ClaimFields, from: 'intake' | 'refresh'): Promise<void> {
    const itemId = claim.itemId;
    await writeBack(claim, f);

    if (!fromClaimForm(f)) {
      // Opened by the team, who may still be filling the item in (the retailer's
      // claim number, the client, No contact): the invitation goes out a little
      // later, as the item is then. Its contact is synced when it is sent.
      db.transaction(() => {
        repo.markEventProcessed(openedKey(itemId));
        jobs.enqueue(JOB.claimInvitation, { itemId }, { dedupeKey: `invite:${itemId}`, delayMs: config.INVITE_DELAY_MINUTES * 60_000 });
        repo.markEventProcessed(doneKey(itemId));
      })();
      log.info({ itemId }, 'intake: claim opened by the team; invitation scheduled');
      return;
    }

    const sent = await sendConfirmation(claim);
    if (sent === 'conflict') return;
    if (sent === 'sent') {
      repo.markEventProcessed(doneKey(itemId));
      return;
    }
    // Nobody to tell yet. The first time, look again in a couple of minutes in
    // case the details arrive late (or the team is still filling the item in);
    // if they are still missing then, tell the team once.
    if (jobs.enqueue(JOB.mondayItemCreated, { itemId }, { dedupeKey: `intake-recheck:${itemId}`, delayMs: CONTACT_RECHECK_DELAY_MS })) {
      log.info({ itemId }, 'intake: no way to reach the claimant yet, re-checking later');
      return;
    }
    // The re-check job tells the team; a refresh in the meantime must not cut it short.
    if (from === 'refresh') return;
    await tellUnreachable(claim);
    repo.markEventProcessed(doneKey(itemId));
  }

  // The invitation for a claim the team opened, once its delay is over: with the
  // claim number and details as they are now. Held while No contact is ticked
  // (the team is told once); a later refresh with the box unticked sends it.
  // Email only: these claimants haven't agreed to texts.
  async function inviteIfDue(claim: Claim, f: ClaimFields): Promise<void> {
    const itemId = claim.itemId;
    if (!openedByTeam(itemId) || !repo.isEventProcessed(inviteDueKey(itemId)) || repo.isEventProcessed(inviteDoneKey(itemId))) return;

    if (fromClaimForm(f)) {
      // The form's answers (its Source) reached the item after create_item: the
      // claimant filed the form themselves, so they get its confirmation.
      const sent = await sendConfirmation(claim);
      if (sent === 'conflict') return;
      if (sent === 'unreachable') await tellUnreachable(claim);
      repo.markEventProcessed(inviteDoneKey(itemId));
      return;
    }
    if (f.noContact) {
      await onceFor(ctx, `invite-held:${itemId}`, (once) =>
        monday.createUpdate(
          itemId,
          html`<p>No contact is ticked, so the claimant wasn't contacted: no invitation was sent. Untick it to send the invitation.</p>`.value,
          once,
        ),
      );
      return;
    }
    if (!claim.email?.trim()) {
      await onceFor(ctx, `invite-no-email:${itemId}`, (once) =>
        monday.createUpdate(itemId, html`<p>No email on this claim, so the claimant wasn't sent an invitation. Add their email address to send it.</p>`.value, once),
      );
      return;
    }
    try {
      await services.notifier.notify(claim, 'invitation', {}, { eventKey: `invitation:${itemId}` });
    } catch (err) {
      // The team has been told on the item; a later refresh sends it once the details are fixed.
      if (err instanceof ContactConflictError) return;
      throw err;
    }
    repo.markEventProcessed(inviteDoneKey(itemId));
    log.info({ itemId }, 'intake: claimant invited');
  }

  // After caching the board's fields: take up a claim number the team typed,
  // finish an intake that didn't complete (or re-sync the contact when the
  // claimant's email or phone changed), and send an invitation that is due.
  async function afterFields(
    claim: Claim,
    f: ClaimFields,
    changed: { contactChanged: boolean; formerPhone: string | null },
    from: 'intake' | 'refresh',
  ): Promise<void> {
    claim = await adoptTypedNumber(claim, f);
    if (!intakeDone(claim.itemId)) await finishIntake(claim, f, from);
    else {
      await writeClaimNumber(claim, f);
      if (changed.contactChanged && (claim.email || claim.phone)) await contactReady(claim, changed.formerPhone);
    }
    await inviteIfDue(repo.getClaim(claim.itemId) ?? claim, f);
  }

  async function handleItemCreated(itemId: string): Promise<void> {
    const item = await fetchItem(itemId);
    if (!item) {
      log.warn({ itemId }, 'intake: item not found, ignoring');
      return;
    }
    if (item.boardId !== board.claimsBoardId) {
      log.info({ itemId, boardId: item.boardId }, 'intake: item is not on the claims board, ignoring');
      return;
    }
    const f = readClaimFields(board, item);
    const statusKey = statusKeyForLabel(board, f.statusLabel);
    const { claim: created, created: isNew } = repo.createClaim(
      {
        itemId,
        claimantName: f.name,
        firstName: f.firstName,
        email: f.email,
        phone: f.phone,
        smsOptIn: f.smsOptIn,
        statusKey,
        statusLabel: statusKey ? f.statusLabel : null,
        amountClaimed: f.amountClaimed,
        clientName: f.clientName,
        damageType: f.damageType,
        receivedAt: receivedAtOf(item),
        // A retailer's number the team typed is kept if it is valid and no
        // other claim has it; so is ours on an item taken in again (e.g. after a
        // restore), so the claimant's number doesn't change under them.
        claimNumber: f.claimNumber,
      },
      (id, version) => services.tokens.tokenHash(services.tokens.portalToken(id, version)),
    );
    // A redelivery or retry picks up wherever the last run stopped; every step below is idempotent.
    const { claim, ...changed } = applyFields(created, f);
    if (isNew) log.info({ itemId, claimNumber: claim.claimNumber }, 'intake: claim created');

    // Local steps first, so a Monday or HighLevel outage doesn't hold them up.
    addSystemMessageOnce(ctx, `intake-message:${itemId}`, itemId, 'Claim received');
    if (cols.intakePhotos) {
      FILE_SYNC_DELAYS_MS.forEach((delayMs, i) =>
        jobs.enqueue(
          JOB.mondayColumnChanged,
          { itemId, columnId: cols.intakePhotos },
          { dedupeKey: `intake-files:${itemId}:${i + 1}`, delayMs },
        ),
      );
    }

    await afterFields(claim, f, changed, 'intake');
  }

  async function refreshClaim(itemId: string): Promise<Claim | null> {
    const before = repo.getClaim(itemId);
    if (!before) return null;
    const item = await fetchItem(itemId);
    if (!item || item.boardId !== board.claimsBoardId) return before;
    const f = readClaimFields(board, item);
    const { claim, ...changed } = applyFields(before, f);
    // Also finishes an intake that stopped partway, e.g. one run inside a status
    // job that failed and is being retried (the claim row exists by then).
    await afterFields(claim, f, changed, 'refresh');
    return repo.getClaim(itemId) ?? claim;
  }

  async function handleInvitationDue(itemId: string): Promise<void> {
    if (!repo.getClaim(itemId)) {
      log.warn({ itemId }, 'intake: invitation due for an item with no claim, ignoring');
      return;
    }
    repo.markEventProcessed(inviteDueKey(itemId));
    // Re-reads the item: the claim number, details and No contact as they are now.
    await refreshClaim(itemId);
  }

  return { handleItemCreated, refreshClaim, handleInvitationDue, openedByTeam };
}
