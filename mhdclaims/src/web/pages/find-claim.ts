import { html } from '../html.js';
import { contactLink, type PublicPage } from './common.js';
import { icon } from './icons.js';

// "Manage your claim": most claimants come to the site for a claim that already
// exists (the team opens most claims for them), so the claim number is the main
// way in, and the email address the fallback. Either way the answer is the same
// whether or not we have a claim, and the private link goes only to the email
// address on the claim.

export const CLAIM_LINK_SENT_BY_NUMBER = "If we have a claim with that number, we've emailed its private link to the email address on the claim.";
export const CLAIM_LINKS_SENT = "If we have claims for that email address, we've emailed you a private link to each one.";

export type FindClaimSent = 'number' | 'email';

const intro = html`<h1>Manage your claim</h1>
<p class="lead">Check where your claim stands, message our team, and add photos, receipts or repair estimates on your private claim page.
  Enter your claim number and we'll email the link to the address on your claim. There's no account or password.</p>`;

const honeypot = (id: string) => html`<div class="hp" aria-hidden="true">
    <label for="${id}">Leave this field empty</label>
    <input type="text" id="${id}" name="website" tabindex="-1" autocomplete="off">
  </div>`;

export function findClaimFormPage(o: { claimNumber?: string; email?: string; error?: string; errorField?: 'claimNumber' | 'email' } = {}): PublicPage {
  const numberError = o.error && o.errorField !== 'email' ? o.error : undefined;
  const emailError = o.error && o.errorField === 'email' ? o.error : undefined;
  return {
    title: 'Manage your claim',
    description: 'Enter your claim number and we will email you a private link to your claim page, where you can check its status, message us and add photos.',
    body: html`<div class="narrow">
${intro}
<form class="card" method="post" action="/find-my-claim">
  ${numberError ? html`<div class="alert alert-error" role="alert" id="number-error">${numberError}</div>` : ''}
  <div class="field">
    <label for="claimNumber">Claim number</label>
    <input type="text" id="claimNumber" name="claimNumber" value="${o.claimNumber ?? ''}" required maxlength="60"
      autocomplete="off" autocapitalize="characters" spellcheck="false"
      ${numberError ? html`aria-invalid="true" aria-describedby="number-error number-hint"` : html`aria-describedby="number-hint"`}>
    <p class="hint" id="number-hint">It's in the emails we've sent you. It may be our number, like HDC-000123, or your retailer's claim number.</p>
  </div>
  ${honeypot('website')}
  <button class="btn btn-primary btn-block" type="submit">Email me my claim link</button>
</form>

<h2>Don't have your claim number?</h2>
<p>Use your email address instead. We'll email you a private link to each claim we have for it.</p>
<form class="card" method="post" action="/find-my-claim">
  ${emailError ? html`<div class="alert alert-error" role="alert" id="email-error">${emailError}</div>` : ''}
  <div class="field">
    <label for="email">Email address</label>
    <input type="email" id="email" name="email" value="${o.email ?? ''}" required maxlength="254"
      autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false"
      ${emailError ? html`aria-invalid="true" aria-describedby="email-error email-hint"` : html`aria-describedby="email-hint"`}>
    <p class="hint" id="email-hint">The email address we have been writing to you at.</p>
  </div>
  ${honeypot('website-email')}
  <button class="btn btn-secondary btn-block" type="submit">Email my claim links</button>
</form>
<p class="small muted">No claim yet? <a href="/start-a-claim">File a claim</a>.</p>
</div>`,
  };
}

export function findClaimSentPage(by: FindClaimSent = 'email'): PublicPage {
  return {
    title: 'Check your email',
    description: 'We have emailed the private link to your claim.',
    noindex: true,
    body: html`<div class="narrow">
<h1>Check your email</h1>
<div class="alert alert-success sent-alert" role="status">
  ${icon('mail', 'icon')}
  <p>${by === 'number' ? CLAIM_LINK_SENT_BY_NUMBER : CLAIM_LINKS_SENT}</p>
</div>
<p>The link opens your private claim page. Please don't forward the email or share the link.</p>
<h2>Didn't get it?</h2>
<ul>
  <li>Wait a few minutes, then check your spam or junk folder.</li>
  ${
    by === 'number'
      ? html`<li>Check the claim number and <a href="/find-my-claim">try again</a>, or use your email address instead.</li>`
      : html`<li>Make sure it's the email address we've been writing to you at. You can <a href="/find-my-claim">try another address</a>, or use your claim number instead.</li>`
  }
  <li>Still stuck? Email ${contactLink()} with your name and delivery address, and we'll help.</li>
</ul>
</div>`,
  };
}
