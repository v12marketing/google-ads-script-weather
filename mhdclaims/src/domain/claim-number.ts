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

// After normalising: 2 to 40 characters from A-Z, 0-9, space, - _ / . #, with
// at least one digit. Every retailer's claim number has one; what the team types
// when there is no number yet ("N/A", "TBD", "PENDING", "--") doesn't.
const VALID_RE = /^(?=.*\d)[A-Z0-9 _\-/.#]{2,40}$/;
// Starts like one of ours. Only exactly ours is accepted there: "HDC-12" or
// "HDC 000123" is a typo of our number, not a retailer's.
const OURS_RE = /^HDC(?:[ _\-/.#]|\d)/;
// Reads like a web address: the claim number goes into every email and text,
// where mail apps would make it a link. A word ending in a dot and two or more
// letters (EVIL.COM, SHOP.CO.UK, EVIL.COM/LOGIN) or a www. is a web address. The
// characters VALID_RE already refuses (: @ < > \) can't get this far. A plain
// "/" is fine (BOBS/12345, MHD-2026/0042), and so are dots between digits or
// before a digit (BOB.778, REF.AB12).
const LINK_LIKE_RE = /WWW\.|[A-Z0-9]\.[A-Z]{2,}(?![A-Z0-9])/;

// Trimmed, inner whitespace collapsed to one space, upper-cased. '' for nothing.
export function normaliseClaimNumber(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
}

// The normalised number when it is one we can use, else null.
export function validClaimNumber(raw: string | null | undefined): string | null {
  const n = normaliseClaimNumber(raw);
  if (!VALID_RE.test(n) || LINK_LIKE_RE.test(n)) return null;
  return OURS_RE.test(n) && claimSeqOf(n) === null ? null : n;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Characters that join two parts of one token ("555-4471", "REF/4471", "A.4471").
const JOINERS = '[-_/.#]';

// Where the claim number first appears in the text as a whole token (not inside
// a longer number or word, nor joined to one by - _ / . #), case-insensitively
// and allowing any run of whitespace where it has a space; -1 when it doesn't.
// Only numbers of at least 4 characters with a digit in them are looked for:
// a short one ("12", "A1") turns up in ordinary text ("I sent 12 photos") and
// would file a reply on the wrong claim.
export function claimNumberIndex(text: string | null | undefined, claimNumber: string): number {
  const n = normaliseClaimNumber(claimNumber);
  if (!text || n.length < 4 || !/\d/.test(n)) return -1;
  const pattern = n.split(' ').map(escapeRegExp).join('\\s+');
  const before = `(?<![A-Za-z0-9])(?<![A-Za-z0-9]${JOINERS})`;
  const after = `(?![A-Za-z0-9])(?!${JOINERS}[A-Za-z0-9])`;
  const m = new RegExp(`${before}${pattern}${after}`, 'i').exec(text);
  return m ? m.index : -1;
}
