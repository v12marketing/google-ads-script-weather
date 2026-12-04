import { labelForStatus, statusKeyForLabel } from '../board-config.js';
import { nowIso } from '../db/index.js';
import type { Claim, StatusKey } from '../domain/types.js';
import { html } from '../web/html.js';
import { businessDayEnd, columnText, onceFor, parseCheckbox } from './claim-fields.js';
import { JOB, type CoreContext, type NoResponseService, type Services } from './contracts.js';
import { formatDate } from './templates.js';

// A claim left on "more info needed" with no reply: after
// NO_RESPONSE_REMINDER_DAYS the claimant is reminded (with the date the claim
// will close), and at the end of that date, NO_RESPONSE_CLOSE_DAYS later, the
// claim is closed. Any message or upload from the claimant (not the STATUS
// keyword), any other status, or the No contact box stops it. The jobs are
// queued once per "more info needed" and check everything again when they come
// due, so a stale one does nothing. NO_RESPONSE_REMINDER_DAYS=0 stops jobs
// already queued too; NO_RESPONSE_CLOSE_DAYS=0 reminds but never closes.

const DAY_MS = 24 * 60 * 60 * 1000;

type Wait = { itemId: string; awaitingSince: string };

export function createNoResponseService(ctx: CoreContext, services: Services): NoResponseService {
  const { board, config, db, repo, monday, jobs, log } = ctx;

  const repliedSince = (c: Claim, since: string): boolean => !!c.lastClaimantActivityAt && c.lastClaimantActivityAt >= since;
  const totalDays = (): number => Number((config.NO_RESPONSE_REMINDER_DAYS + config.NO_RESPONSE_CLOSE_DAYS).toFixed(2));
  const remindersOn = (): boolean => config.NO_RESPONSE_REMINDER_DAYS > 0;
  const closingOn = (): boolean => remindersOn() && config.NO_RESPONSE_CLOSE_DAYS > 0;

  function statusChanged(claim: Claim, key: StatusKey | null, eventKey: string): { claim: Claim; closedForNoResponse: boolean } {
    return db.transaction(() => {
      let c = claim;
      // The integration's own close (handleCloseDue, recorded once the board
      // shows it) is taken by the first status event after it. When that is
      // Monday's webhook for our "closed" label, the claimant gets the
      // closed-for-no-reply message. Any other event means the team has moved
      // the claim on (an internal label too: "Waiting on carrier" is a reopen), so
      // the mark goes and a later close is an ordinary one. The event that took
      // it is recorded, so a retry of its job sends the same message.
      const tookKey = `${eventKey}:closed-for-no-response`;
      let closedForNoResponse = repo.isEventProcessed(tookKey);
      if (!closedForNoResponse && c.closedForNoResponseAt) {
        if (key === 'closed' && repo.markEventProcessed(`no-response-closed:${c.itemId}:${c.closedForNoResponseAt}`)) {
          repo.markEventProcessed(tookKey);
          closedForNoResponse = true;
        } else {
          c = repo.updateClaim(c.itemId, { closedForNoResponseAt: null }) ?? c;
        }
      }
      if (key === 'more_info_needed' && remindersOn()) {
        if (c.noContact) {
          // No reminder could go to them, so no wait starts; and an earlier
          // request's jobs no longer match this one.
          if (c.awaitingSince) c = repo.updateClaim(c.itemId, { awaitingSince: null, noResponseRemindedAt: null }) ?? c;
        } else if (repo.markEventProcessed(`awaiting:${eventKey}`)) {
          const awaitingSince = nowIso();
          c = repo.updateClaim(c.itemId, { awaitingSince, noResponseRemindedAt: null }) ?? c;
          jobs.enqueue(
            JOB.noResponseReminder,
            { itemId: c.itemId, awaitingSince },
            { dedupeKey: `no-response-reminder:${c.itemId}:${awaitingSince}`, delayMs: config.NO_RESPONSE_REMINDER_DAYS * DAY_MS },
          );
        }
      }
      return { claim: c, closedForNoResponse };
    })();
  }

  // The item's status on the board now: its key (null for an internal label),
  // or undefined when the item is gone. Read because an internal label ("Waiting
  // on carrier") leaves the cached status as it was, yet means the team isn't
  // waiting on the claimant any more. The No contact box is read with it and
  // cached, so a box ticked while its webhook was missed (or before the claim
  // cached it) still stops the reminder and the close.
  async function boardStatus(itemId: string): Promise<StatusKey | null | undefined> {
    const noContactCol = board.columns.noContact;
    const item = await monday.getItem(itemId, [board.columns.status, ...(noContactCol ? [noContactCol] : [])]);
    if (!item || item.boardId !== board.claimsBoardId) return undefined;
    if (noContactCol) {
      const noContact = parseCheckbox(item.columnValues[noContactCol]);
      if (repo.getClaim(itemId)?.noContact !== noContact) repo.updateClaim(itemId, { noContact });
    }
    return statusKeyForLabel(board, columnText(item.columnValues[board.columns.status]));
  }

  // The claim, if it is still waiting on this same "more info needed" with no
  // reply since. Read fresh each time: the claimant can write on the claim page
  // while a job is waiting for Monday.
  function stillWaiting(p: Wait): Claim | null {
    const c = repo.getClaim(p.itemId);
    if (!c || c.awaitingSince !== p.awaitingSince || c.statusKey !== 'more_info_needed' || repliedSince(c, p.awaitingSince)) return null;
    return c;
  }

  async function handleReminderDue(p: Wait): Promise<void> {
    const { itemId } = p;
    if (!remindersOn()) {
      log.info({ itemId }, 'no-response: reminders are off (NO_RESPONSE_REMINDER_DAYS is 0), not reminding');
      return;
    }
    let claim = stillWaiting(p);
    // Checked again after the board read, which takes a moment.
    if (!claim || (await boardStatus(itemId)) !== 'more_info_needed' || !(claim = stillWaiting(p))) {
      log.info({ itemId }, 'no-response: reminder no longer due (reply, new status or a newer request)');
      return;
    }
    const eventKey = `no-response-reminder:${itemId}:${p.awaitingSince}`;
    if (claim.noContact) {
      await onceFor(ctx, `${eventKey}:no-contact`, (once) =>
        monday.createUpdate(
          itemId,
          html`<p>No reply from the claimant since more information was asked for, but No contact is ticked, so they weren't sent a reminder and the claim won't be closed automatically.</p>`.value,
          once,
        ),
      );
      return;
    }
    // When it was first sent, so a retry promises the claimant the same date.
    if (!claim.noResponseRemindedAt) claim = repo.updateClaim(itemId, { noResponseRemindedAt: nowIso() }) ?? claim;
    const closing = closingOn();
    // The claimant has the whole of the date they are given, in New York time.
    const closeDay = new Date(Date.parse(claim.noResponseRemindedAt!) + config.NO_RESPONSE_CLOSE_DAYS * DAY_MS).toISOString();
    const closeDate = closing ? formatDate(closeDay) : '';

    const sent = await services.notifier.notify(claim, 'no_response_reminder', { closeDate }, { eventKey });
    if (!sent.emailSent && !sent.smsSent) {
      // They can't be held to a date they were never told.
      await onceFor(ctx, `${eventKey}:unreachable`, (once) =>
        monday.createUpdate(
          itemId,
          html`<p>No reply from the claimant since more information was asked for, but they couldn't be sent a reminder (no email, and texts are off), so the claim won't be closed automatically.</p>`.value,
          once,
        ),
      );
      return;
    }
    await onceFor(ctx, `${eventKey}:update`, (once) =>
      monday.createUpdate(
        itemId,
        closing
          ? html`<p>No reply from the claimant since more information was asked for, so they've been sent a reminder. The claim will be closed automatically at the end of ${closeDate} (New York time) if they still don't reply. Change the status to stop this.</p>`.value
          : html`<p>No reply from the claimant since more information was asked for, so they've been sent a reminder. The claim won't be closed automatically (NO_RESPONSE_CLOSE_DAYS is 0).</p>`.value,
        once,
      ),
    );
    if (closing) {
      const closeAt = businessDayEnd(closeDay);
      jobs.enqueue(JOB.noResponseClose, p, { dedupeKey: `no-response-close:${itemId}:${p.awaitingSince}`, delayMs: Math.max(0, closeAt - Date.now()) });
    }
    log.info({ itemId }, 'no-response: claimant reminded');
  }

  // Sets the board's closed label, then records that the integration closed the
  // claim for no reply: the status webhook that follows (status.ts) takes that
  // record and sends the closed_no_response message instead of the usual one.
  // Jobs run one at a time, so it finds the record.
  async function handleCloseDue(p: Wait): Promise<void> {
    const { itemId } = p;
    const claim = repo.getClaim(itemId);
    if (!claim || claim.awaitingSince !== p.awaitingSince || !claim.noResponseRemindedAt) return;
    if (!closingOn()) {
      log.info({ itemId }, 'no-response: closing is off (NO_RESPONSE_REMINDER_DAYS or NO_RESPONSE_CLOSE_DAYS is 0), not closing');
      return;
    }
    const updateKey = `no-response-close:${itemId}:${p.awaitingSince}:update`;
    // An earlier attempt of this job closed it on the board, and no status event
    // since has moved the claim on: only its note is left to post.
    if (!claim.closedForNoResponseAt) {
      const stop = (why: string) => log.info({ itemId }, `no-response: not closing (${why})`);
      if (repliedSince(claim, p.awaitingSince)) return stop('the claimant replied');
      if (claim.noContact) {
        await onceFor(ctx, `no-response-close:${itemId}:${p.awaitingSince}:no-contact`, (once) =>
          monday.createUpdate(itemId, html`<p>No reply from the claimant after the reminder, but No contact is ticked, so the claim was left open.</p>`.value, once),
        );
        return stop('No contact is ticked');
      }
      const closedLabel = labelForStatus(board, 'closed');
      if (!closedLabel) {
        await onceFor(ctx, `no-response-close:${itemId}:${p.awaitingSince}:no-label`, (once) =>
          monday.createUpdate(itemId, html`<p>No reply from the claimant after the reminder, but no board status is set up as "closed", so the claim was left open.</p>`.value, once),
        );
        return stop('no closed label');
      }
      const current = await boardStatus(itemId);
      // Read again: a reply or a status change may have come in during the board read.
      const fresh = stillWaiting(p);
      if (!fresh) return stop('a reply or a new status came in');
      if (fresh.noContact) return stop('No contact is ticked');
      if (current !== 'more_info_needed') return stop('the status has moved on');
      await monday.changeColumnValues(board.claimsBoardId, itemId, { [board.columns.status]: { label: closedLabel } });
      // Only once the board shows it: a close that didn't happen must not turn
      // the team's own later close into a "closed for no reply".
      repo.updateClaim(itemId, { closedForNoResponseAt: nowIso() });
    }
    await onceFor(ctx, updateKey, (once) =>
      monday.createUpdate(itemId, html`<p>Closed automatically: no reply from the claimant within ${totalDays()} days.</p>`.value, once),
    );
    log.info({ itemId }, 'no-response: claim closed for no reply');
  }

  return { statusChanged, handleReminderDue, handleCloseDue };
}
