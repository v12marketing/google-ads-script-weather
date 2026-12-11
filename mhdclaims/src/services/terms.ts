import { nowIso } from '../db/index.js';
import type { Claim } from '../domain/types.js';
import { businessDate } from './claim-fields.js';
import { JOB, type CoreContext, type Services, type TermsService } from './contracts.js';

// The terms (and texts choice) a claimant accepts the first time they open their
// claim page (routes/portal.ts). Recorded at once; the item is updated by a job.

export function createTermsService(ctx: CoreContext, _services: Services): TermsService {
  const { board, db, repo, monday, jobs, log } = ctx;
  const cols = board.columns;

  function accept(claim: Claim, o: { smsOptIn: boolean | null }): Claim {
    return db.transaction(() => {
      const fresh = repo.getClaim(claim.itemId) ?? claim;
      if (fresh.termsAcceptedAt) return fresh;
      // Their own choice on the page wins over what the board said.
      const smsOptIn = o.smsOptIn !== null && o.smsOptIn !== fresh.smsOptIn ? o.smsOptIn : null;
      const updated =
        repo.updateClaim(fresh.itemId, { termsAcceptedAt: nowIso(), ...(smsOptIn !== null ? { smsOptIn } : {}) }) ?? fresh;
      if (smsOptIn !== null || cols.termsAccepted) {
        jobs.enqueue(JOB.termsToMonday, { itemId: fresh.itemId, smsOptIn }, { dedupeKey: `terms:${fresh.itemId}` });
      }
      log.info({ itemId: fresh.itemId, smsChanged: smsOptIn !== null }, 'terms: claimant accepted the terms');
      return updated;
    })();
  }

  async function syncToMonday(p: { itemId: string; smsOptIn: boolean | null }): Promise<void> {
    const claim = repo.getClaim(p.itemId);
    if (!claim?.termsAcceptedAt) return;
    const values: Record<string, unknown> = {};
    if (cols.termsAccepted) values[cols.termsAccepted] = { date: businessDate(claim.termsAcceptedAt) };
    if (p.smsOptIn !== null) values[cols.smsOptIn] = p.smsOptIn ? { checked: 'true' } : null;
    if (!Object.keys(values).length) return;
    await monday.changeColumnValues(board.claimsBoardId, p.itemId, values);
    // A refresh that ran before this job read the board's old texts choice back
    // into the cache; the board has the claimant's own now.
    if (p.smsOptIn !== null && claim.smsOptIn !== p.smsOptIn) repo.updateClaim(p.itemId, { smsOptIn: p.smsOptIn });
    log.info({ itemId: p.itemId }, 'terms: acceptance written to Monday');
  }

  return { accept, syncToMonday };
}
