import { html } from '../html.js';
import { SITE } from '../site-info.js';
import { checklist, ctaBand, WHAT_YOU_NEED, type PublicPage } from './common.js';
import { FAQ, faqItem } from './faq.js';
import { heroArt, icon } from './icons.js';

const TEASER_IDS = ['how-long', 'status', 'payment', 'bank-safe'];

export function homePage(): PublicPage {
  const teaser = FAQ.filter((f) => TEASER_IDS.includes(f.id));
  return {
    title: 'Manage your delivery damage claim',
    description:
      'Check your delivery damage claim, message the claims team and add photos or repair estimates on your private claim page. No claim yet? File one online.',
    body: html`<section class="hero" aria-labelledby="hero-title">
  <div class="hero-text">
    <p class="eyebrow">${SITE.deliveryCompanyName ? html`<span>For deliveries by <span class="nowrap">${SITE.deliveryCompanyName}</span></span>` : 'Delivery damage claims'}</p>
    <h1 id="hero-title">Your delivery damage claim, in one place.</h1>
    <p class="lead">Check where your claim stands, message our claims team, and add photos, receipts or repair estimates.
      Enter your claim number and we'll email you a private link to your claim page. There's no account or password.</p>
    <div class="actions">
      <a class="btn btn-primary btn-lg" href="/find-my-claim">Manage your claim</a>
      <a class="btn btn-secondary btn-lg" href="/start-a-claim">File a claim</a>
    </div>
    <p class="small muted">Had an email from us? It has a private link straight to your claim page. Delivery damaged and no claim yet? File one online.</p>
  </div>
  <div class="hero-art">${heroArt}</div>
</section>

<section class="section" aria-labelledby="how-title">
  <h2 id="how-title">How it works</h2>
  <ol class="steps">
    <li class="step">
      <span class="step-icon">${icon('mail')}</span>
      <span class="step-num" aria-hidden="true">Step 1</span>
      <h3>Get your claim page</h3>
      <p>If your claim has been passed to us, we email you your claim number and a private link. If not, file a claim online
        and you'll get them right away.</p>
    </li>
    <li class="step">
      <span class="step-icon">${icon('camera')}</span>
      <span class="step-num" aria-hidden="true">Step 2</span>
      <h3>Add photos and keep in touch</h3>
      <p>Add photos, receipts or repair estimates and message our team on your claim page. We email you at every step, and
        text you too if you choose.</p>
    </li>
    <li class="step">
      <span class="step-icon">${icon('payment')}</span>
      <span class="step-num" aria-hidden="true">Step 3</span>
      <h3>Settle and get paid</h3>
      <p>If we offer a settlement, you sign it online and choose payment by mailed check or direct deposit.</p>
    </li>
  </ol>
  <p><a href="/how-it-works">More about how it works</a></p>
</section>

<section class="section grid-2" aria-label="Before you start">
  <div class="card">
    <h2>What you'll need to file a claim</h2>
    ${checklist(WHAT_YOU_NEED)}
    <p class="small muted">Don't have everything? You can still file now and add documents later.</p>
  </div>
  <div class="callout">
    ${icon('mail', 'icon callout-icon')}
    <div>
      <h2>Updates come to you</h2>
      <p>Each time your claim moves forward, we email you, and text you too if you opt in. No need to call or chase us.</p>
      <p>Every email has a private link to your claim page, where you can check the status, message our team and add photos
        or documents. There's no account or password: the first time you open it on a new device, we email you a one-time code.</p>
    </div>
  </div>
</section>

<section class="section" aria-labelledby="faq-title">
  <h2 id="faq-title">Common questions</h2>
  <div class="faq">
    ${teaser.map((f) => faqItem(f))}
  </div>
  <p><a href="/faq">See all questions</a></p>
</section>

${ctaBand()}`,
  };
}
