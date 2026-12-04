import { statusKeyForLabel } from '../board-config.js';
import { html } from '../web/html.js';
import { addSystemMessageOnce, columnText, onceFor } from './claim-fields.js';
import type { CoreContext, Services, StatusService } from './contracts.js';

// Labels as Monday shows them, compared case- and whitespace-insensitively.
const normLabel = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function createStatusService(ctx: CoreContext, services: Services): StatusService {
  const { board, repo, monday, log } = ctx;

  // The item's status label on the board right now (null when empty), or
  // undefined when the item is no longer on the claims board.
  async function boardStatusLabel(itemId: string): Promise<string | null | undefined> {
    const item = await monday.getItem(itemId, [board.columns.status]);
    if (!item || item.boardId !== board.claimsBoardId) return undefined;
    return columnText(item.columnValues[board.columns.status]);
  }

  async function handleStatusChanged(itemId: string, label: string | null, eventId?: string): Promise<void> {
    // Recorded only when the whole event has been handled, so a job retry after a
    // failure still runs; the steps inside are idempotent on their own keys. The
    // suffix keeps it apart from the notifier's eventKey records.
    const doneKey = eventId ? `status:${eventId}:done` : null;
    if (doneKey && repo.isEventProcessed(doneKey)) return;

    // Status changed before (or without) a create_item delivery: run intake first.
    if (!repo.getClaim(itemId)) await services.intake.handleItemCreated(itemId);
    let claim = await services.intake.refreshClaim(itemId);
    if (!claim) {
      log.warn({ itemId }, 'status: no claim for item, ignoring');
      return;
    }

    // Monday redelivers out of order, and a failed job is retried after later
    // status jobs may have run, so an event is acted on only while its label is
    // still the board's. A newer change has its own event, and refreshClaim has
    // already cached the board's current status: a stale event changes nothing,
    // sends nothing and never starts a settlement.
    // An internal label is the exception: it never replaces the claimant-facing
    // status (the claim page keeps showing it) and its event sends nothing. So
    // while the board shows one, an event for the status the claim still shows
    // is still due, e.g. a retry after its first attempt failed to send.
    const current = await boardStatusLabel(itemId);
    const labelKey = statusKeyForLabel(board, label);
    const stillShown =
      current !== undefined && statusKeyForLabel(board, current) === null && labelKey !== null && labelKey === claim.statusKey;
    if (current === undefined || (normLabel(current) !== normLabel(label) && !stillShown)) {
      log.info({ itemId, eventId }, 'status: stale status event (the board has moved on, or the item is gone), ignoring');
      if (doneKey) repo.markEventProcessed(doneKey);
      return;
    }

    const statusLabel = stillShown ? (claim.statusLabel ?? label) : current;
    const key = statusKeyForLabel(board, statusLabel);
    if (!key || !statusLabel) {
      // Internal label: nothing for the claimant. The team has moved the claim
      // on, so it ends a close for no reply (no-response.ts).
      services.noResponse.statusChanged(claim, null, `status:${eventId ?? `${itemId}:internal`}`);
      log.info({ itemId }, 'status: internal status, no message');
      if (doneKey) repo.markEventProcessed(doneKey);
      return;
    }
    claim = repo.updateClaim(itemId, { statusKey: key, statusLabel }) ?? claim;
    // "received" says what intake's confirmation already said (Monday may fire a
    // status event for the new item's initial label). Sharing the confirmation's
    // event key sends it once, whichever runs first; the timeline already has
    // "Claim received".
    const isReceived = key === 'received';
    const eventKey = isReceived ? `confirmation:${itemId}` : `status:${eventId ?? `${itemId}:${key}`}`;
    // More info needed starts the wait for the claimant's reply; the
    // integration's own close for no reply gets its own message (no-response.ts).
    const changed = services.noResponse.statusChanged(claim, key, eventKey);
    claim = changed.claim;

    // A claim the team opened hears from us first by its invitation: it goes
    // out now if it hasn't (not for "received", which sends nothing to these
    // claims). While it can't (the team has been told why), neither this
    // status's message nor its settlement document goes. With No contact ticked
    // the notifier and the settlement service hold them back themselves.
    if (!isReceived && !claim.noContact && !(await services.intake.inviteFirst(itemId))) {
      await onceFor(ctx, `${eventKey}:held-for-invitation`, (once) =>
        monday.createUpdate(
          itemId,
          html`<p>Not sent to the claimant: their invitation hasn't gone out yet (see the note on this item), and it must be the first thing they get from us. Held back: the "${statusLabel}" status message${key === 'settlement_offered' ? ' and the settlement document' : ''}. If they should still get it, set the status again once the invitation has gone out.</p>`
            .value,
          once,
        ),
      );
      if (doneKey) repo.markEventProcessed(doneKey);
      return;
    }
    claim = repo.getClaim(itemId) ?? claim;

    if (key === 'settlement_offered') {
      await services.settlement.sendSettlement(claim);
      claim = repo.getClaim(itemId) ?? claim;
      // No document went out (amount missing, another open settlement, ...): the
      // settlement service has told the team; the claimant hears once it is sent.
      if (!claim.settlementSentAt || claim.settlementSignedAt) {
        if (doneKey) repo.markEventProcessed(doneKey);
        return;
      }
    }

    if (!isReceived) addSystemMessageOnce(ctx, `${eventKey}:message`, itemId, `Status updated: ${statusLabel}`);
    // A claim the team opened hears from us first by its invitation, not by
    // the received message (the confirmation's twin).
    if (isReceived && services.intake.openedByTeam(itemId)) {
      if (doneKey) repo.markEventProcessed(doneKey);
      return;
    }
    // settlement_signed: the template carries the payment form link. A claim
    // the integration closed because the claimant never replied gets its own
    // closing message.
    const template = key === 'closed' && changed.closedForNoResponse ? 'closed_no_response' : key;
    await services.notifier.notify(claim, template, {}, { eventKey });
    if (doneKey) repo.markEventProcessed(doneKey);
  }

  return { handleStatusChanged };
}
