import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { DEMO_DOCUMENT_ID_RE, DemoOutbox, type DemoOutboxEntry } from '../../adapters/highlevel/demo.js';
import { parseHighLevelWebhook } from '../../adapters/highlevel/webhook.js';
import { BUSINESS_TIME_ZONE } from '../../services/claim-fields.js';
import { JOB, type AppContext } from '../../services/contracts.js';
import { formatMoney } from '../../services/templates.js';
import { safeEqualStrings } from '../admin-auth.js';
import { html, type Html } from '../html.js';
import { page } from '../layout.js';
import { SITE } from '../site-info.js';
import { contentSecurityPolicy } from './public.js';

// The test site's stand-in for HighLevel's signing page (DEMO_MODE only: these
// routes don't exist otherwise). A settlement document's link (adapters/
// highlevel/demo.ts) opens it. Signing or declining here queues exactly the job
// HighLevel's "Documents & Contracts" workflow webhook would (routes/webhooks.ts),
// with the event its parser makes, so the claim takes the real signed and
// declined paths: the signature is checked through the stand-in, the board moves
// to Settlement signed, and the status message with the payment form link goes out.
//
// Like HighLevel's own link, whoever has it can sign, and its id can't be
// guessed. The form carries a token only this server can make, so another site
// can't submit it for a visitor, and only a document still out for signing
// changes: pressing a button twice does nothing more.

type DocParams = { Params: { documentId: string } };

const field = (body: unknown, name: string): string | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  const v = (body as Record<string, unknown>)[name];
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === 'string' ? first : undefined;
};

const dateTimeFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: BUSINESS_TIME_ZONE });
const formatDateTime = (iso: string | null): string => (iso ? dateTimeFormat.format(new Date(iso)) : '');

export async function registerDemoRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { config, db, jobs, log } = ctx;
  const outbox = new DemoOutbox(db);

  const formToken = (documentId: string): string => createHmac('sha256', config.APP_SECRET).update(`demo-sign:${documentId}`).digest('base64url');

  const send = (reply: FastifyReply, status: number, title: string, body: Html): FastifyReply =>
    reply
      .code(status)
      .type('text/html; charset=utf-8')
      .header('Content-Security-Policy', contentSecurityPolicy())
      .header('Cache-Control', 'no-store')
      .header('X-Robots-Tag', 'noindex, nofollow')
      .send(page({ title, body, noindex: true, minimalHeader: true, demo: true }));

  const notFound = (reply: FastifyReply): FastifyReply =>
    send(
      reply,
      404,
      'Document not found',
      html`<h1>Document not found</h1><p class="lead">There is no settlement document at this link on the test site.</p>`,
    );

  const documentFor = (documentId: string): DemoOutboxEntry | null => (DEMO_DOCUMENT_ID_RE.test(documentId) ? outbox.document(documentId) : null);

  function documentView(d: DemoOutboxEntry, notice?: Html): Html {
    const amount = formatMoney(d.amount);
    const state =
      d.status === 'signed'
        ? html`<div class="alert alert-success" role="status">Signed on the test site ${formatDateTime(d.signedAt)}. In a minute or so the claim moves to Settlement signed, and the claimant is sent the link to the payment form.</div>`
        : d.status === 'declined'
          ? html`<div class="alert alert-info" role="status">Declined on the test site. The claims team is told on the Monday item, within about 10 minutes of the document being sent.</div>`
          : html`<form method="post" action="/demo/sign/${d.documentId!}" class="actions">
<input type="hidden" name="_token" value="${formToken(d.documentId!)}">
<button type="submit" name="action" value="sign" class="btn btn-primary">Sign (test site)</button>
<button type="submit" name="action" value="decline" class="btn btn-secondary">Decline</button>
</form>`;
    return html`<div class="demo-document">
<h1>Settlement agreement</h1>
<p class="lead">Test site: this page stands in for the settlement document HighLevel will send for e-signature once it is connected. Nothing signed here is binding.</p>
${notice ?? ''}
<div class="card stack">
<p><strong>Claimant:</strong> ${d.claimantName ?? ''}<br><strong>Claim number:</strong> ${d.claimNumber ?? ''}<br><strong>Settlement amount:</strong> ${amount}</p>
<h2>Agreement (placeholder text)</h2>
<p>The wording of the real agreement is being prepared with counsel and will be in HighLevel's document.</p>
<p>I, ${d.claimantName ?? 'the claimant'}, accept ${amount} from ${SITE.legalEntityName} in full and final settlement of claim ${d.claimNumber ?? ''}.</p>
${state}
</div>
</div>`;
  }

  app.get<DocParams>('/demo/sign/:documentId', async (req, reply) => {
    const d = documentFor(req.params.documentId);
    if (!d) return notFound(reply);
    return send(reply, 200, 'Settlement agreement (test site)', documentView(d));
  });

  app.post<DocParams>('/demo/sign/:documentId', { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const d = documentFor(req.params.documentId);
    if (!d) return notFound(reply);
    const token = field(req.body, '_token');
    if (!token || !safeEqualStrings(token, formToken(d.documentId!))) {
      const notice = html`<div class="alert alert-error" role="alert">That form couldn't be verified, so nothing was changed. Please try again.</div>`;
      return send(reply, 403, 'Settlement agreement (test site)', documentView(d, notice));
    }
    const action = field(req.body, 'action');
    if (action !== 'sign' && action !== 'decline') {
      return send(reply, 400, 'Settlement agreement (test site)', documentView(d, html`<div class="alert alert-error" role="alert">Choose Sign or Decline.</div>`));
    }
    const answer = action === 'sign' ? 'signed' : 'declined';
    // What HighLevel's workflow would post (its Custom Data), parsed as the
    // webhook route parses it.
    const event = parseHighLevelWebhook({
      customData: {
        hdc_event: answer === 'signed' ? 'document_signed' : 'document_declined',
        contact_id: d.contactId,
        claim_number: d.claimNumber ?? '',
        document_id: d.documentId,
      },
    });
    if (!event) throw new Error('demo: the signing event did not parse');
    // Answer and job together, as the webhook route enqueues: a second press
    // (or an answer after the other button) changes nothing and queues nothing.
    const queued = db.transaction((): boolean => {
      if (!outbox.answer(d.documentId!, answer, req.ip)) return false;
      jobs.enqueue(answer === 'signed' ? JOB.highlevelDocumentSigned : JOB.highlevelDocumentDeclined, event);
      return true;
    })();
    log.info({ itemId: d.itemId, answer, queued }, 'demo: settlement document answered on the signing page');
    return reply.redirect(`/demo/sign/${encodeURIComponent(d.documentId!)}`, 303);
  });
}
