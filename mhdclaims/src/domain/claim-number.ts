// Claim numbers. Ours are HDC-000123, one per claim from our own sequence. The
// team can also type a retailer's number (My Home Delivery, Bob's, ...) into the
// Claim # column, in whatever format that retailer uses; the claim then goes by
// that. Both are stored and compared in one normal form, so "abc 123" and
// "ABC  123" are the same claim.

export const formatClaimNumber = (seq: number): string => `HDC-${String(seq).padStart(6, '0')}`;

// The sequence number of a claim number exactly as formatClaimNumber writes it, else null.
export function claimSeqOf(claimNumber: string | null | undefined): number | null {
  const m = /^HDC-(\d{6,9})$/.exec(claimNumber?.trim() ?? '');
  if (!m) return null;
  const seq = Number(m[1]);
  return seq > 0 && formatClaimNumber(seq) === claimNumber!.trim() ? seq : null;
}

// After normalising: 2 to 40 characters from A-Z, 0-9, space, - _ / . #
const VALID_RE = /^[A-Z0-9 _\-/.#]{2,40}$/;
// Starts like one of ours. Only exactly ours is accepted there: "HDC-12" or
// "HDC 000123" is a typo of our number, not a retailer's.
const OURS_RE = /^HDC(?:[ _\-/.#]|\d)/;

// Trimmed, inner whitespace collapsed to one space, upper-cased. '' for nothing.
export function normaliseClaimNumber(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
}

// The normalised number when it is one we can use, else null.
export function validClaimNumber(raw: string | null | undefined): string | null {
  const n = normaliseClaimNumber(raw);
  if (!VALID_RE.test(n)) return null;
  return OURS_RE.test(n) && claimSeqOf(n) === null ? null : n;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Where the claim number first appears in the text as a whole token (not inside
// a longer number or word), case-insensitively and allowing any run of
// whitespace where it has a space; -1 when it doesn't.
export function claimNumberIndex(text: string | null | undefined, claimNumber: string): number {
  const n = normaliseClaimNumber(claimNumber);
  if (!text || !n) return -1;
  const pattern = n.split(' ').map(escapeRegExp).join('\\s+');
  const m = new RegExp(`(?<![A-Za-z0-9])${pattern}(?![A-Za-z0-9])`, 'i').exec(text);
  return m ? m.index : -1;
}
