import { AsyncLocalStorage } from 'node:async_hooks';

// The claim an email or text is being sent for. HighLevel's API only takes a
// contact, and one contact can carry several claims (the same claimant's), so
// the notifier names the claim around each send. Only the demo stand-in
// (demo.ts) reads it, to file what it keeps under the right claim; the real
// client never looks, so it changes nothing about what is sent.
const scope = new AsyncLocalStorage<{ itemId: string }>();

export function sendingForClaim<T>(itemId: string, send: () => Promise<T>): Promise<T> {
  return scope.run({ itemId }, send);
}

// The claim named by the sendingForClaim call this runs inside, if any.
export function claimBeingSentFor(): string | null {
  return scope.getStore()?.itemId ?? null;
}
