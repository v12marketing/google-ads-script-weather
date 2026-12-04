import {
  EVENT_TEMPLATE_KEYS,
  STATUS_KEYS,
  type Claim,
  type EventTemplateKey,
  type MessageTemplate,
  type StatusKey,
  type TemplateKey,
  type TemplateVars,
} from '../domain/types.js';
import { BUSINESS_TIME_ZONE } from './claim-fields.js';
import type { CoreContext, Services, TemplateService } from './contracts.js';

// Default copy for every claimant message. The team can override any of it from
// /admin; overrides live in the templates table and `reset` falls back to these.
// Rules baked into the copy: every email carries the claim number and the private
// claim link with a do-not-forward note (the sign-in code email carries no link,
// see NO_CLAIM_LINK_TEMPLATE_KEYS); SMS identifies the sender and never
// carries amounts; settlement amounts never appear in email or SMS.

export const ALL_TEMPLATE_KEYS: readonly TemplateKey[] = [...STATUS_KEYS, ...EVENT_TEMPLATE_KEYS];

// Never sent by SMS: the login code proves the claimant reads the claim's email,
// claim links answer a request made for an email address, and the invitation
// goes to people whose claim the team opened, who haven't agreed to texts.
export const EMAIL_ONLY_TEMPLATE_KEYS: ReadonlySet<TemplateKey> = new Set<TemplateKey>(['login_code', 'claim_links', 'invitation']);

// Event templates that also have claim page text: shown instead of the status's
// own while it applies (services/no-response.ts, routes/portal.ts).
export const PORTAL_TEXT_EVENT_KEYS: ReadonlySet<TemplateKey> = new Set<TemplateKey>(['closed_no_response']);

// Emails without the claim-page link or button. The sign-in code is asked for on
// the claim page and only works in that browser: a link in the email would open
// the page in another browser (often the phone's), where the code can't work.
export const NO_CLAIM_LINK_TEMPLATE_KEYS: ReadonlySet<TemplateKey> = new Set<TemplateKey>(['login_code']);

export const TEMPLATE_VAR_NAMES: ReadonlyArray<keyof TemplateVars> = [
  'firstName',
  'claimantName',
  'claimNumber',
  'portalUrl',
  'statusLabel',
  'dateReceived',
  'amountClaimed',
  'settlementAmount',
  'paymentFormUrl',
  'message',
  'code',
  'claimList',
  'clientName',
  'closeDate',
];

const PRIVATE_NOTE = "This link is private to you, so please don't forward this email.";
const SIGN_OFF = 'Kind regards,\nThe Home Delivery Claims team';
const claimLink = (lead = 'Your claim page:') => `${lead}\n{{portalUrl}}\n\n${PRIVATE_NOTE}`;
const email = (...paragraphs: string[]) => ['Hi {{firstName}},', ...paragraphs, SIGN_OFF].join('\n\n');

const CONFIRMATION_BODY = email(
  "Thank you for filing your claim with us. We're sorry your delivery arrived damaged, and we're here to help.",
  'Claim number: {{claimNumber}}\nDate received: {{dateReceived}}',
  "A claims specialist will review your details and photos. If we need anything else, we'll let you know. There's nothing you need to do right now.",
  claimLink('You can check your claim, send us a message or add photos at any time on your private claim page:'),
);
const CONFIRMATION_SMS =
  'Home Delivery Claims: We received your claim {{claimNumber}}. Track it, message us or add photos here: {{portalUrl}} Reply STOP to opt out, HELP for help.';

const STATUS_DEFAULTS: Record<StatusKey, Omit<MessageTemplate, 'key'>> = {
  received: {
    emailSubject: "We've received your claim {{claimNumber}}",
    emailBody: CONFIRMATION_BODY,
    sms: CONFIRMATION_SMS,
    portalText:
      "We've received your claim and it's in line for review. A claims specialist will look over your details and photos, and we'll email you as soon as there's news. If you have more photos or documents, you're welcome to add them below.",
  },
  under_review: {
    emailSubject: 'Your claim {{claimNumber}} is being reviewed',
    emailBody: email(
      "A claims specialist is now reviewing your claim {{claimNumber}}. We'll go through your details, photos and any documents you've sent.",
      "If we need anything else from you, we'll let you know. Otherwise, there's nothing you need to do right now.",
      claimLink(),
    ),
    sms: "Home Delivery Claims: Your claim {{claimNumber}} is now being reviewed. We'll be in touch if we need anything. Details: {{portalUrl}}",
    portalText:
      "A claims specialist is reviewing your claim, photos and documents. If we need anything else, we'll post a message here and email you. There's nothing you need to do right now.",
  },
  more_info_needed: {
    emailSubject: 'We need a little more information for claim {{claimNumber}}',
    emailBody: email(
      'To keep your claim {{claimNumber}} moving, we need a little more information from you.',
      'Please open your claim page and read the latest message from our team. It explains what we need. You can reply there and add photos or documents right from your phone or computer.',
      claimLink('Open your claim page:'),
    ),
    sms: 'Home Delivery Claims: We need a bit more information for claim {{claimNumber}}. Please read the message on your claim page and add any documents: {{portalUrl}}',
    portalText:
      "We need a little more information to keep your claim moving. Please read the latest message from our team below, then reply or add the photos or documents we asked for. We'll pick your claim back up as soon as we have them.",
  },
  estimate_in_progress: {
    emailSubject: "Claim {{claimNumber}}: we're preparing your estimate",
    emailBody: email(
      "We're now working out the cost to repair or replace the damaged items on your claim {{claimNumber}}.",
      "This can take a little time, especially if we're waiting on quotes. We'll email you as soon as it's ready.",
      claimLink(),
    ),
    sms: "Home Delivery Claims: We're preparing the estimate for claim {{claimNumber}} and will let you know when it's ready. Details: {{portalUrl}}",
    portalText:
      "We're working out the cost to repair or replace your damaged items. This can take a little time if we're waiting on quotes. We'll email you as soon as it's ready, and there's nothing you need to do in the meantime.",
  },
  settlement_offered: {
    emailSubject: 'Your settlement offer for claim {{claimNumber}} is ready',
    emailBody: email(
      "Good news: we've prepared a settlement offer for your claim {{claimNumber}}.",
      "You'll get a separate email from us shortly with the settlement document. Please review it and, if you agree, sign it electronically. It only takes a few minutes. Can't find it? Check your spam or junk folder, or send us a message from your claim page and we'll resend it.",
      'If you have any questions about the offer, just reply to this email or send us a message from your claim page before you sign.',
      claimLink(),
    ),
    sms: 'Home Delivery Claims: Your settlement offer for claim {{claimNumber}} is ready. Watch for an email with the document to review and sign. Details: {{portalUrl}}',
    portalText:
      "We've sent you a settlement offer to review and sign electronically. Look for an email from us with the settlement document. Can't find it? Check your spam or junk folder, or send us a message below and we'll resend it. If you have questions about the offer, send us a message below before you sign. Once you've signed, we'll ask how you'd like to be paid.",
  },
  settlement_signed: {
    emailSubject: "Claim {{claimNumber}}: choose how you'd like to be paid",
    emailBody: email(
      "Thank you for signing your settlement for claim {{claimNumber}}. We've received it.",
      "The last step is to choose how you'd like to be paid: by mailed check or by direct deposit (ACH) to your bank account. Please fill in our secure payment form:\n{{paymentFormUrl}}",
      "You'll also find the form on your claim page. For your security, please only enter bank details in that form, and never send them by email or text. We'll send your payment once we have your details.",
      claimLink(),
    ),
    sms: "Home Delivery Claims: Thank you for signing! Please choose how you'd like to be paid for claim {{claimNumber}} (check or direct deposit) on your claim page: {{portalUrl}}",
    portalText:
      "Thank you for signing your settlement. The last step is to tell us how you'd like to be paid, by mailed check or direct deposit (ACH), using the secure payment form linked on this page. Please never send bank details by email or text. We'll send your payment once your details are in.",
  },
  payment_sent: {
    emailSubject: 'Your payment for claim {{claimNumber}} is on its way',
    emailBody: email(
      'Your settlement payment for claim {{claimNumber}} has been sent, using the payment method you chose.',
      'Direct deposits usually arrive within a few business days. Mailed checks can take a little longer.',
      "If your payment hasn't arrived after two weeks, please reply to this email or send us a message from your claim page and we'll look into it.",
      claimLink(),
    ),
    sms: 'Home Delivery Claims: Your payment for claim {{claimNumber}} has been sent. Details: {{portalUrl}}',
    portalText:
      "Your payment has been sent using the method you chose. Direct deposits usually arrive within a few business days; mailed checks can take a little longer. If it hasn't arrived after two weeks, send us a message below and we'll look into it.",
  },
  closed: {
    emailSubject: 'Your claim {{claimNumber}} is now closed',
    emailBody: email(
      'Your claim {{claimNumber}} is now closed. Thank you for your patience while we worked on it. We know a damaged delivery is frustrating, and we appreciate you letting us help.',
      'Your claim page will stay available if you want to look back at messages or documents. If you have a question, you can still reply to this email or send us a message there.',
      claimLink(),
    ),
    sms: 'Home Delivery Claims: Your claim {{claimNumber}} is now closed. Thank you for your patience. Details: {{portalUrl}}',
    portalText:
      'This claim is closed. Thank you for your patience while we worked on it. You can still look back at your messages and documents here, and if you have a question, send us a message below.',
  },
  denied: {
    emailSubject: 'An update on your claim {{claimNumber}}',
    emailBody: email(
      "Thank you for your patience while we reviewed your claim {{claimNumber}}. After a careful review, we weren't able to approve it.",
      "We know this isn't the news you were hoping for. You'll find more detail from our team on your claim page.",
      "If you have questions, or new information or photos you'd like us to consider, please reply to this email or send us a message from your claim page. We'll get back to you.",
      claimLink(),
    ),
    sms: "Home Delivery Claims: There's an update on your claim {{claimNumber}}. Please check your email or your claim page: {{portalUrl}}",
    portalText:
      "We weren't able to approve this claim. We know this isn't the news you were hoping for. If you have questions, or new information or photos you'd like us to consider, send us a message below and we'll get back to you.",
  },
};

const EVENT_DEFAULTS: Record<EventTemplateKey, Omit<MessageTemplate, 'key'>> = {
  confirmation: {
    emailSubject: "We've received your claim ({{claimNumber}})",
    emailBody: CONFIRMATION_BODY,
    sms: CONFIRMATION_SMS,
    portalText: '',
  },
  new_message: {
    emailSubject: 'New message about your claim {{claimNumber}}',
    emailBody: email(
      'You have a new message about claim {{claimNumber}}:',
      '{{message}}',
      'You can reply to this email, or answer on your claim page, where you can also add photos or documents:\n{{portalUrl}}',
      PRIVATE_NOTE,
    ),
    sms: 'Home Delivery Claims: You have a new message about claim {{claimNumber}}. Read and reply here: {{portalUrl}}',
    portalText: '',
  },
  login_code: {
    emailSubject: 'Your sign-in code for claim {{claimNumber}}',
    emailBody: email(
      "Here's your code to open claim {{claimNumber}} on this device:",
      '{{code}}',
      "The code works for 10 minutes. Please don't share it with anyone. Our team will never ask you for it.",
      "If you didn't try to open your claim, you can ignore this email. Your claim stays private.",
    ),
    sms: '',
    portalText: '',
  },
  claim_links: {
    emailSubject: 'Your claim links from Home Delivery Claims',
    emailBody: email(
      // Sent for an email address (every claim on it) or a claim number (that one).
      'You asked us to help you find your claim. Here is the link to each claim we found for you:',
      '{{claimList}}',
      "These links are private to you, so please don't forward this email.",
      "If you didn't ask for this, you can safely ignore this email.",
    ),
    sms: '',
    portalText: '',
  },
  status_reply: {
    emailSubject: '',
    emailBody: '',
    sms: 'Home Delivery Claims: Claim {{claimNumber}}: {{statusLabel}}. Details: {{portalUrl}}',
    portalText: '',
  },
  invitation: {
    emailSubject: 'Your delivery damage claim {{claimNumber}}',
    emailBody: email(
      "We're Home Delivery Claims, and we're handling the damage claim for your recent delivery.",
      'Claim number: {{claimNumber}}',
      claimLink(
        'To get started, please add photos of the damage, and any receipts or repair estimates, on your private claim page. You can also send us a message there, or simply reply to this email:',
      ),
    ),
    // Email only: these claimants haven't agreed to texts.
    sms: '',
    portalText: '',
  },
  no_response_reminder: {
    emailSubject: 'Claim {{claimNumber}}: we still need your reply',
    emailBody: email(
      "We're still waiting for the information we asked for on your claim {{claimNumber}}, and we'd like to keep your claim moving.",
      "Please reply to this email, or add the information on your claim page, by {{closeDate}}. If we don't hear from you by then, we'll close your claim.",
      claimLink('Open your claim page:'),
    ),
    sms: 'Home Delivery Claims: We still need your reply for claim {{claimNumber}}. Please reply or add the information on your claim page by {{closeDate}}, or the claim will be closed: {{portalUrl}}',
    portalText: '',
  },
  closed_no_response: {
    emailSubject: 'Claim {{claimNumber}} has been closed',
    emailBody: email(
      "We've closed your claim {{claimNumber}} because we didn't receive the information we asked for.",
      "If you'd still like us to review it, just reply to this email and we'll take another look.",
      claimLink('You can still look back at your messages and documents on your claim page:'),
    ),
    sms: "Home Delivery Claims: We've closed claim {{claimNumber}} because we didn't receive the information we asked for. Reply if you'd still like us to review it. Details: {{portalUrl}}",
    portalText:
      "We closed this claim because we didn't receive the information we asked for. If you'd still like us to review it, send us a message below or reply to our email, and we'll take another look.",
  },
};

// The reminder's default when claims aren't closed for no reply
// (NO_RESPONSE_CLOSE_DAYS=0): the same, without a closing date to keep to.
export const REMINDER_WITHOUT_CLOSING: Readonly<MessageTemplate> = Object.freeze({
  key: 'no_response_reminder',
  emailSubject: EVENT_DEFAULTS.no_response_reminder.emailSubject,
  emailBody: email(
    "We're still waiting for the information we asked for on your claim {{claimNumber}}, and we'd like to keep your claim moving.",
    'Please reply to this email, or add the information on your claim page, as soon as you can.',
    claimLink('Open your claim page:'),
  ),
  sms: 'Home Delivery Claims: We still need your reply for claim {{claimNumber}}. Please reply or add the information on your claim page: {{portalUrl}}',
  portalText: '',
});

// Uses the closing date: written for claims that are closed for no reply.
export const namesCloseDate = (t: Pick<MessageTemplate, 'emailSubject' | 'emailBody' | 'sms'>): boolean =>
  [t.emailSubject, t.emailBody, t.sms].some((s) => /\{\{\s*closeDate\s*\}\}/.test(s));

export const DEFAULT_TEMPLATES: Readonly<Record<TemplateKey, Readonly<MessageTemplate>>> = Object.freeze(
  Object.fromEntries(
    Object.entries({ ...STATUS_DEFAULTS, ...EVENT_DEFAULTS }).map(([key, t]) => [key, Object.freeze({ key, ...t })]),
  ) as Record<TemplateKey, MessageTemplate>,
);

// Used when the board has no label (or it was cleared).
const STATUS_FALLBACK_LABELS: Record<StatusKey, string> = {
  received: 'Received',
  under_review: 'Under review',
  more_info_needed: 'More information needed',
  estimate_in_progress: 'Estimate in progress',
  settlement_offered: 'Settlement offered',
  settlement_signed: 'Settlement signed',
  payment_sent: 'Payment sent',
  closed: 'Closed',
  denied: 'Denied',
};

const dateFormat = new Intl.DateTimeFormat('en-US', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: 'long', day: 'numeric' });
const moneyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// "October 22, 2026", in the business's time zone.
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : dateFormat.format(d);
}

// "$1,250.00"
export function formatMoney(amount: number | null | undefined): string {
  return amount === null || amount === undefined || !Number.isFinite(amount) ? '' : moneyFormat.format(amount);
}

const isTemplateKey = (k: unknown): k is TemplateKey => typeof k === 'string' && (ALL_TEMPLATE_KEYS as readonly string[]).includes(k);
const isStatusKey = (k: TemplateKey): k is StatusKey => (STATUS_KEYS as readonly string[]).includes(k);
const assertKey = (k: unknown): TemplateKey => {
  if (!isTemplateKey(k)) throw new Error(`Unknown template key: ${String(k)}`);
  return k;
};

const LIMITS = { emailSubject: 200, emailBody: 20_000, sms: 1_000, portalText: 5_000 } as const;
const normalize = (s: unknown): string => (typeof s === 'string' ? s.replace(/\r\n?/g, '\n') : '');

export function createTemplateService(ctx: CoreContext, services: Services): TemplateService {
  // With NO_RESPONSE_CLOSE_DAYS=0 claims are reminded but never closed, so the
  // reminder must not give a date by which they will be.
  const closing = (): boolean => ctx.config.NO_RESPONSE_CLOSE_DAYS > 0;
  const getDefault = (key: TemplateKey): MessageTemplate =>
    assertKey(key) === 'no_response_reminder' && !closing() ? { ...REMINDER_WITHOUT_CLOSING } : { ...DEFAULT_TEMPLATES[key] };

  return {
    getDefault,

    get(key) {
      const saved = ctx.repo.getTemplateOverride(assertKey(key));
      // An edited reminder is used only while it fits the setting it was written
      // for: one that gives the closing date while closing is off would promise
      // a close that never comes, and one without it while closing is on would
      // let a claim close on a date the claimant was never told. The default
      // for the current setting is sent instead.
      if (saved && key === 'no_response_reminder' && namesCloseDate(saved) !== closing()) return getDefault(key);
      return saved ?? getDefault(key);
    },

    save(t, updatedBy) {
      const key = assertKey(t.key);
      const clean: MessageTemplate = {
        key,
        emailSubject: normalize(t.emailSubject).replace(/\s+/g, ' ').trim(),
        emailBody: normalize(t.emailBody).trim(),
        sms: EMAIL_ONLY_TEMPLATE_KEYS.has(key) ? '' : normalize(t.sms).trim(),
        portalText: isStatusKey(key) || PORTAL_TEXT_EVENT_KEYS.has(key) ? normalize(t.portalText).trim() : '',
      };
      for (const [field, max] of Object.entries(LIMITS) as Array<[keyof typeof LIMITS, number]>) {
        if (clean[field].length > max) throw new Error(`Template ${key}: ${field} is longer than ${max} characters`);
      }
      ctx.repo.saveTemplate(clean, updatedBy);
    },

    reset: (key) => ctx.repo.deleteTemplateOverride(assertKey(key)),

    vars(claim: Claim, extra: Partial<TemplateVars> = {}): TemplateVars {
      let paymentFormUrl = '';
      try {
        paymentFormUrl = services.payment.paymentFormUrl(claim);
      } catch {
        // Payment form unavailable: the template line renders empty and the claim page still links it.
      }
      const vars: TemplateVars = {
        firstName: claim.firstName.trim() || 'there',
        claimantName: claim.claimantName.trim(),
        claimNumber: claim.claimNumber,
        portalUrl: services.tokens.portalUrl(claim),
        statusLabel: claim.statusLabel?.trim() || (claim.statusKey ? STATUS_FALLBACK_LABELS[claim.statusKey] : ''),
        dateReceived: formatDate(claim.receivedAt),
        amountClaimed: formatMoney(claim.amountClaimed),
        settlementAmount: formatMoney(claim.settlementAmount),
        paymentFormUrl,
        message: '',
        code: '',
        claimList: '',
        clientName: claim.clientName?.trim() ?? '',
        closeDate: '',
      };
      for (const [k, v] of Object.entries(extra) as Array<[keyof TemplateVars, unknown]>) {
        if (v !== undefined && v !== null && TEMPLATE_VAR_NAMES.includes(k)) vars[k] = String(v);
      }
      return vars;
    },

    // Single pass, so a value that itself contains "{{...}}" (a claimant's
    // message, say) is never expanded.
    render(text, vars) {
      const values = vars as unknown as Record<string, unknown>;
      return text.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_m, name: string) => {
        const v = Object.hasOwn(values, name) ? values[name] : undefined;
        return v === undefined || v === null ? '' : String(v);
      });
    },
  };
}
