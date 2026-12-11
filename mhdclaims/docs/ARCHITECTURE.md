# HomeDeliveryClaims — architecture

One Node 22 / TypeScript service (Fastify) serves the public site, the claimant
portal, the admin page and the webhook endpoints, and runs the background job
worker. SQLite (better-sqlite3) holds the portal cache; files are cached on disk.
The Monday board is the record. Deployed with Docker Compose behind Caddy.

## Flows

**New claim.** The claimant fills in the Monday WorkForm embedded on
`/start-a-claim`, or (most often) the team opens the item on the board. Monday
creates an item and fires `create_item` →
`POST /webhooks/monday/<secret>` → job `monday.item_created` → `intake`:
allocate `HDC-000123` (SQLite sequence, idempotent per item; an item that already
carries a number no other claim has keeps it: ours after a restore, or a
retailer's that the team typed), write the
claim number, date received (New York date) and portal link back to the item,
upsert the HighLevel contact, send the confirmation email (+ SMS if opted in).
With the optional Source column, only items whose Source is the form's get the
confirmation; any other new item was opened by the team, and job
`claim.invitation_due` sends the invitation (email only) `INVITE_DELAY_MINUTES`
later, re-reading the item first (held while No contact is ticked; a refresh
after it is unticked sends it; not sent while the claim is closed, denied or
paid, but still due if it is reopened). The invitation is always the
claimant's first message: a status message or `To claimant:` message due
before it sends it at once first (`intake.inviteFirst`), and waits with it
(dropped, with a note) when it can't go.
Intake is resumable: a status or file event on an item whose intake didn't finish
completes it. Any item created on
the claims board is treated as a claim (form, manual, import). Files in the form's
photo column may arrive after `create_item`, so intake schedules delayed file syncs.

**Claim numbers.** Every claim has a sequence number; its claim number is ours
(`HDC-000123`) or a retailer's, stored normalised (`domain/claim-number.ts`).
A valid number has a digit and doesn't read like a web address. The Claim #
column is subscribed: a different valid number no other claim has is adopted
(one update on the item; the HighLevel contact is re-synced, retried by later
refreshes until it works: `contact-number-sync:<itemId>`); a cleared, invalid or
taken one, an HDC number other than the claim's own, or any change once a
settlement document has gone out, is overwritten with the claim's number (with
an update saying why). The column is read again just before that write, and a
number typed meanwhile is left for its own webhook. Our own write-back reads
the same as the claim, so it ends there. `getClaimByNumber` (claim lookups,
admin search) and inbound routing still find a claim by its own HDC number
after it took a retailer's.

**Status change.** `change_status_column_value` → job → `status`: map the label to
a `StatusKey` via `config/board.json`; unknown labels are internal (no message).
The board's current label is read first: an event that no longer matches it (a
late retry or redelivery) is stale and does nothing, unless the board has moved
on only to an internal label and the event's status is still the one the claim
page shows (e.g. a retry after a failed send). Otherwise send the template
for that status. `settlement_offered` also starts the settlement.

**No reply.** A status change to `more_info_needed` records `awaitingSince` and
queues `claim.no_response_reminder` (`NO_RESPONSE_REMINDER_DAYS`). It does nothing
unless the claim (cache and board) is still on that same request with no
message, reply or upload from the claimant since (and No contact isn't ticked);
then it sends the reminder with the close date and queues
`claim.no_response_close` for the end of that date in New York
(`NO_RESPONSE_CLOSE_DAYS`; with 0, no close and no date), which, under the same
checks made again after its board read, sets the board's closed label and then
marks the claim closed for no reply. The mark is a one-shot: the first status
event after it takes it, and if that is closed it sends `closed_no_response`
instead of `closed`; any other status event, internal labels included, clears
it. `NO_RESPONSE_REMINDER_DAYS=0` makes queued jobs stand down.

**Contact identity.** HighLevel sends to a contact's own email/phone and its
upsert matches on email OR phone. So a claim's messages only go through a
contact whose email is the claim's (texts: whose phone is), re-read from
HighLevel before every send, and an upsert never rewrites the email of another
claim's contact (the phone is left off instead, and texts are off for that
claim). When no such contact can be had, nothing is sent and the team is told.
A claim without an email is only texted, through a contact with its phone
(whatever email that has). An email or phone edit on the board (subscribed
column) refreshes the claim and re-syncs the contact; an email change also
forgets the claim's trusted browsers and unused login codes. A phone the claim
no longer has is taken off its contacts (the upsert never clears one), and an
upsert that gave another claim's contact this claim's email (HighLevel had the
number on it) puts that claim's details back first.

**Settlement.** `settlement` writes `claim_number` / `settlement_amount` to the
HighLevel contact's custom fields, sends the Documents & Contracts template
(`POST /proposals/templates/send`) and stores both returned ids, the amount
sent and the contact it went to: the claim's own contact can change while the
document is out (an email or phone edit), and its signature check, webhooks and
the one-open-settlement rule stay with the document's contact. A HighLevel workflow (trigger: Documents & Contracts, Status = Completed,
Template = Settlement; action: Webhook) calls `POST /webhooks/highlevel/<secret>`.
We never trust that call alone: `verifySignedDocument` checks status, expiry and
every signer's `hasCompleted` + `signedDate` via `GET /proposals/document`. When
verified: record it, set the board to the settlement-signed label, post an update.
A send whose response was lost is looked up in HighLevel before sending again; a
document that leaves HighLevel's list (declined, deleted) is given up on after a
day with a note to the team. The claimant's signing link (`shareLink`) is shown
on the claim page once HighLevel lists it.
The signed PDF is **not available via HighLevel's API**: the update asks the team
to download it from HighLevel and attach it to the signed-settlement column (which
is claimant-visible, so it then appears on the claim page). A poller re-checks
unsigned settlements every 15 minutes in case a webhook was missed. Never two open
settlements per HighLevel contact at once (contact fields are shared).

**Payment details.** After signing, the claim page links to the payment WorkForm
on the private finance board, pre-filled (`?<lookup>=value`) with the claim number
and an HMAC of it and the claim's link version (so **Replace the claim link** also
retires it). Bank details go straight from the claimant's browser to Monday;
this service never receives them. If `paymentBoard` is configured, the service
reads only the claim-number and signature columns of new payment items (looking
again over a few minutes while they are empty), labels the item Verified / Check
claim number / Duplicate submission, and marks the claim's payment step done.
Finance pays through the bank and sets the claim to "Payment sent" → final message.

**Messages.** A Monday update starting with `To claimant:` (not authored by the
integration user) → stored as a message, emailed (+ SMS) to the claimant with the
text and the portal link. Claimant writes on the portal → stored at once, then a
job posts it as an update (`From claimant (portal): …`), sets the optional reply
flag column and notifies the people in the item's Adjuster column (else
`notifyUserIds`). Email/SMS replies arrive from a HighLevel workflow (trigger:
Customer Replied; action: Webhook) or a marketplace `InboundMessage` webhook →
posted to the item the same way: the claim whose number (ours or a retailer's) the
subject or text names, else the contact's newest open claim (the team is told about the
others). A reply from a contact a claim had before its email or phone changed
is filed on that claim, with a note for the team (keywords from it are ignored). An SMS that is just `STATUS` gets an automatic reply per open claim
instead. `STOP` marks the claim opted out of SMS. Updates without the prefix are
internal: never sent, and never stored (not even in the job queue).

**Files.** File columns listed in `sharedFileColumns`, plus the signed-settlement,
intake-photo and claimant-upload columns, are mirrored into the cache on
`change_column_value` events (download server-side; Monday's `public_url` is
never exposed). Every other file column is internal and never read. Claimant
uploads on the portal are stored at once and attached to the claimant-uploads
column by a job; a repair estimate goes to the optional Estimates column
(claimant-visible, listed on its own on the claim page).

**Portal access.** Links are `/c/<token>` where token =
HMAC(APP_SECRET, `portal:<itemId>:<tokenVersion>`), so every email can include
it without storing it; only its SHA-256 is stored, for lookup. The first visit
from a browser asks for a 6-digit code emailed to the claim's address (10 min
expiry, 5 attempts; 3 per browser per 15 min and 20 per claim per day). The code
only works in the browser that asked for it, so its email carries no claim link.
Success sets a long-lived httpOnly device cookie trusted for that claim. Then,
once per claim (`REQUIRE_TERMS_ACCEPTANCE`), the claimant accepts the terms and
chooses texts before anything else on the page works; a job writes the date
and a changed texts choice to the item. `/find-my-claim` ("Manage your claim")
emails a claim's link to the claim's own address for its claim number, or links
for an address, without revealing whether either is known. Number lookups are
limited per number (3 an hour), for everyone together (100 an hour) and to one
email per claim per day; neither lookup sends to a claim with No contact
ticked or one the team opened whose invitation hasn't gone out.

**No contact.** While the item's optional No contact box is ticked
(`claim.noContact`, refreshed with the other fields), nothing automated reaches
the claimant: the notifier refuses every template but `login_code` and posts
one update per held-back event; `To claimant:` messages, settlement documents
and STATUS replies are refused with a note; no no-reply wait starts. Nothing
held back is sent later; unticking it sends only a due invitation.

**Test site (`DEMO_MODE=true`).** `server.ts` uses `adapters/highlevel/demo.ts`
instead of the HighLevel client: it sends nothing, keeps contacts in
`demo_contacts` and every email, text and settlement document in `demo_outbox`
(migration 7; empty on the live site), filed under the claim the notifier names
around each send (`send-scope.ts`). The claim page shows the browser its sign-in
code (derived, not random, in demo mode so it can be shown again; nothing more
is stored) and that claim's kept messages; `/admin/outbox` shows them all. A
document's link opens `/demo/sign/<id>` (`web/routes/demo.ts`, registered only
in demo mode), whose Sign / Decline queue the same jobs, with the same parsed
event, as HighLevel's workflow webhook. Every page carries a test-site banner.
The app refuses to start in demo mode on the live domain.

## Code layout

- `src/config.ts`, `src/board-config.ts` — environment and board mapping.
- `src/db/` — schema/migrations and `Repo` (all SQL).
- `src/adapters/monday|highlevel/` — `types.ts` (interfaces), `client.ts` (real
  API), `fake.ts` (tests), `webhook.ts` (payload parsing/verification);
  `highlevel/demo.ts` (the test site's stand-in, `DEMO_MODE`).
- `src/services/` — one module per concern, wired in `src/context.ts`; job
  handlers in `handlers.ts`; the durable queue in `jobs.ts`.
- `src/web/` — Fastify app, routes, layout, static assets.

## Rules

- Webhook handlers only validate, dedupe and enqueue, then return 200. All API
  work happens in jobs (retry with backoff, dead-letter visible in /admin).
- Jobs must be idempotent: they can run more than once. Monday writes made once
  per key (`onceFor`) carry a matching Idempotency-Key, so a retry after a lost
  response doesn't post twice. Monday's daily-limit errors park a job until the
  reset instead of using up its attempts. On shutdown the worker finishes the
  job it is running. Done jobs are deleted after 7 days.
- Never log or store bank details, `public_url`s, portal tokens or login codes.
  (The test site's `demo_outbox` keeps the emails it would have sent, links and
  codes included: showing them is its job. It stays empty on the live site.)
- Claim amounts don't go in SMS. Settlement amounts appear on the claim page and
  the settlement document, not in email or SMS.
