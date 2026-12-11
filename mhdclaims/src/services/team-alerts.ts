import type { Claim } from '../domain/types.js';
import { errMessage, onceFor, parsePeople } from './claim-fields.js';
import type { CoreContext } from './contracts.js';

// Telling the team about claimant activity (a message from the claim page, an
// email or text reply, an upload): an in-app notification to the claim's
// adjuster, and the item's "New reply" flag.

// The people in the item's adjuster column (columns.adjuster), else
// notifyUserIds. Read from the board each time, so a claim reassigned there
// alerts its new adjuster straight away.
export async function alertRecipients(ctx: CoreContext, itemId: string): Promise<string[]> {
  const col = ctx.board.columns.adjuster;
  if (col) {
    const item = await ctx.monday.getItem(itemId, [col]);
    const people = item && item.boardId === ctx.board.claimsBoardId ? parsePeople(item.columnValues[col]) : [];
    if (people.length) return people;
  }
  return ctx.board.notifyUserIds;
}

// In-app notification to each recipient, once per user per key, so a retried
// job only notifies the ones that failed.
export async function notifyTeam(ctx: CoreContext, claim: Claim, keyBase: string, text: string): Promise<void> {
  for (const userId of await alertRecipients(ctx, claim.itemId)) {
    await onceFor(ctx, `${keyBase}:notify:${userId}`, (once) => ctx.monday.notifyUser(userId, claim.itemId, text, once));
  }
}

// Sets the item's reply flag (columns.replyFlag) to replyFlagLabel, once per
// piece of activity; the team clears it. It never fails the step it belongs to:
// if Monday refuses (the label was renamed or deleted, say) that is logged and
// nothing is posted, and the claimant's next message sets it again.
export async function flagReply(ctx: CoreContext, claim: Claim, keyBase: string): Promise<void> {
  const col = ctx.board.columns.replyFlag;
  if (!col) return;
  const key = `${keyBase}:reply-flag`;
  if (ctx.repo.isEventProcessed(key)) return;
  try {
    await ctx.monday.changeColumnValues(ctx.board.claimsBoardId, claim.itemId, { [col]: { label: ctx.board.replyFlagLabel } });
    ctx.repo.markEventProcessed(key);
  } catch (err) {
    ctx.log.warn({ itemId: claim.itemId, err: errMessage(err) }, 'team alerts: setting the reply flag failed');
  }
}

// Both, for one piece of claimant activity. The flag first: it is the cheaper
// signal, and a notification that fails retries the job (the flag is then skipped).
export async function alertTeam(ctx: CoreContext, claim: Claim, keyBase: string, text: string): Promise<void> {
  await flagReply(ctx, claim, keyBase);
  await notifyTeam(ctx, claim, keyBase, text);
}
