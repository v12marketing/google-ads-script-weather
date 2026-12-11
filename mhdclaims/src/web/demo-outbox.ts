import type { DemoChannel } from '../adapters/highlevel/demo.js';
import type { BoardConfig } from '../board-config.js';
import type { AppConfig } from '../config.js';
import { linkCheck } from '../services/email-html.js';
import { escapeHtml, raw, type Html } from './html.js';

// The test site (DEMO_MODE) shows what the HighLevel stand-in kept instead of
// sending: on the claim page (that claim's only) and in /admin (Outbox). Emails
// are shown as their plain-text version, which every email carries alongside
// the HTML: the HTML needs inline styles, which these pages' Content-Security-
// Policy blocks, and text can't run anything. As in the emails themselves, only
// links to our own site and the payment form are clickable.

export const CHANNEL_NAMES: Record<DemoChannel, string> = {
  email: 'Email',
  sms: 'Text message',
  document: 'Settlement document',
};

// The URLs the notifier links in emails: the site and the payment form (no query).
export function outboxLinkPrefixes(config: Pick<AppConfig, 'PUBLIC_BASE_URL'>, board: Pick<BoardConfig, 'paymentForm'>): string[] {
  const prefixes = [config.PUBLIC_BASE_URL];
  try {
    const u = new URL(board.paymentForm.url);
    prefixes.push(`${u.origin}${u.pathname}`);
  } catch {
    // no payment form link then
  }
  return prefixes;
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}]+$/;

// Kept text as paragraphs and line breaks, escaped, with allowed URLs as links.
export function outboxText(text: string, linkPrefixes: string[]): Html {
  const allowed = linkCheck(linkPrefixes);
  const line = (l: string): string => {
    let out = '';
    let last = 0;
    for (const m of l.matchAll(URL_RE)) {
      const url = m[0].replace(TRAILING_PUNCT_RE, '');
      if (!/^https?:\/\/./.test(url) || !allowed(url)) continue;
      const u = escapeHtml(url);
      out += `${escapeHtml(l.slice(last, m.index))}<a href="${u}" rel="noopener noreferrer">${u}</a>`;
      last = m.index + url.length;
    }
    return out + escapeHtml(l.slice(last));
  };
  const paras = text
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n[ \t]*\n+/)
    .map((p) => `<p>${p.split('\n').map(line).join('<br>')}</p>`);
  return raw(paras.join('\n'));
}
