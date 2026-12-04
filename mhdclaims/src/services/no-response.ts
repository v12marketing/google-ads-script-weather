import { labelForStatus, statusKeyForLabel } from '../board-config.js';
import { nowIso } from '../db/index.js';
import type { Claim, StatusKey } from '../domain/types.js';
import { html } from '../web/html.js';
import { columnText, onceFor } from './claim-fields.js';
import { JOB, type CoreContext, type NoResponseService, type Services } from './contracts.js';
import { formatDate } from './templates.js';

// A claim left on "more info needed" with no reply: after
// NO_RESPONSE_REMINDER_DAYS the claimant is reminded (with the date the claim
// will close), and NO_RESPONSE_CLOSE_DAYS after that the claim is closed. Any
// message or upload from the claimant (not the STATUS keyword), or any other
// status, stops it. The jobs are queued once per "more info needed" and check
// everything again when they come due, so a stale one does nothing.

const DAY_MS = 24 * 60 * 60 * 1000;

type Wait = { itemId: string; awaitingSince: string };

export function createNoResponseService(ctx: CoreContext, services: Services): NoResponseService {
  const { board, config, db, repo, monday, jobs, log } = ctx;

  const repliedSince = (c: Claim, since: string): boolean => !!c.lastClaimantActivityAt && c.lastClaimantActivityAt >= since;
  const totalDays = (): number => Number((config.NO_RESPONSE_REMINDER_DAYS + config.NO_RESPONSE_CLOSE_DAYS).toFixed(2));

  function statusChanged(claim: Claim, key: StatusKey, eventKey: string): Claim {
    return db.transaction(() => {
      let c = claim;
      // The team moved the claim on from a close for no reply (or reopened it).
      if (key !== 'closed' && c.closedForNoResponseAt) c = repo.updateClaim(c.itemId, { closedForNoResponseAt: null }) ?? c;
      if (key === 'more_info_needed' && config.NO_RESPONSE_REMINDER_DAYS > 0 && repo.markEventProcessed(`awaiting:${eventKey}`)) {
        const awaitingSince = nowIso();
        c = repo.updateClaim(c.itemId, { awaitingSince, noResponseRemindedAt: null }) ?? c;
        jobs.enqueue(
          JOB.noResponseReminder,
          { itemId: c.itemId, awaitingSince },
          { dedupeKey: `no-response-reminder:${c.itemId}:${awaitingSince}`, delayMs: config.NO_RESPONSE_REMINDER_DAYS * DAY_MS },
        );
      }
      return c;
    })();
  }

  // The item's status on the board now: its key (null for an internal label),
  // or undefined when the item is gone. Read because an internal label ("Waiting
  // on carrier") leaves the cached status as it was, yet means the team isn't
  // waiting on the claimant any more.
  async function boardStatus(itemId: string): Promise<StatusKey | null | undefined> {
    const item = await monday.getItem(itemId, [board.columns.status]);
    if (!item || item.boardId !== board.claimsBoardId) return undefined;
    return statusKeyForLabel(board, columnText(item.columnValues[board.columns.status]));
  }

  // The claim, if it is still waiting on this same "more info needed" with no reply since.
  function stillWaiting(p: Wait): Claim | null {
    const c = repo.getClaim(p.itemId);
    if (!c || c.awaitingSince !== p.awaitingSince || c.statusKey !== 'more_info_needed' || repliedSince(c, p.awaitingSince)) return null;
    return c;
  }

  async function handleReminderDue(p: Wait): Promise<void> {
    const { itemId } = p;
    let claim = stillWaiting(p);
    if (!claim || (await boardStatus(itemId)) !== 'more_info_needed') {
      log.info({ itemId }, 'no-response: reminder no longer due (reply, new status or a newer request)');
      return;
    }
    // When it was first sent, so a retry promises the claimant the same date.
    if (!claim.noResponseRemindedAt) claim = repo.updateClaim(itemId, { noResponseRemindedAt: nowIso() }) ?? claim;
    const closeAt = Date.parse(claim.noResponseRemindedAt!) + config.NO_RESPONSE_CLOSE_DAYS * DAY_MS;
    const closeDate = formatDate(new Date(closeAt).toISOString());
    const eventKey = `no-response-reminder:${itemId}:${p.awaitingSince}`;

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
        html`<p>No reply from the claimant since more information was asked for, so they've been sent a reminder. The claim will be closed automatically on ${closeDate} if they still don't reply. Change the status to stop this.</p>`.value,
        once,
      ),
    );
    jobs.enqueue(JOB.noResponseClose, p, { dedupeKey: `no-response-close:${itemId}:${p.awaitingSince}`, delayMs: Math.max(0, closeAt - Date.now()) });
    log.info({ itemId }, 'no-response: claimant reminded');
  }

  // Marks the claim closed for no reply, then sets the board's closed label: the
  // status webhook that follows (status.ts) sends the closed_no_response message
  // instead of the usual one. Jobs run one at a time, so it finds the mark.
  async function handleCloseDue(p: Wait): Promise<void> {
    const { itemId } = p;
    const claim = repo.getClaim(itemId);
    if (!claim || claim.awaitingSince !== p.awaitingSince || !claim.noResponseRemindedAt) return;
    // An earlier attempt of this job got as far as marking it.
    const closing = !!claim.closedForNoResponseAt;
    const stop = (why: string) => {
      if (closing) repo.updateClaim(itemId, { closedForNoResponseAt: null });
      log.info({ itemId }, `no-response: not closing (${why})`);
    };
    if (repliedSince(claim, p.awaitingSince)) return stop('the claimant replied');
    const closedLabel = labelForStatus(board, 'closed');
    if (!closedLabel) {
      await onceFor(ctx, `no-response-close:${itemId}:${p.awaitingSince}:no-label`, (once) =>
        monday.createUpdate(itemId, html`<p>No reply from the claimant after the reminder, but no board status is set up as "closed", so the claim was left open.</p>`.value, once),
      );
      return stop('no closed label');
    }
    const current = await boardStatus(itemId);
    if (current === 'more_info_needed' && claim.statusKey === 'more_info_needed') {
      if (!closing) repo.updateClaim(itemId, { closedForNoResponseAt: nowIso() });
      await monday.changeColumnValues(board.claimsBoardId, itemId, { [board.columns.status]: { label: closedLabel } });
    } else if (!(closing && current === 'closed')) {
      return stop('the status has moved on');
    }
    await onceFor(ctx, `no-response-close:${itemId}:${p.awaitingSince}:update`, (once) =>
      monday.createUpdate(itemId, html`<p>Closed automatically: no reply from the claimant within ${totalDays()} days.</p>`.value, once),
    );
    log.info({ itemId }, 'no-response: claim closed for no reply');
  }

  return { statusChanged, handleReminderDue, handleCloseDue };
}
