# Go-live plan

Where HomeDeliveryClaims.com runs, what to have ready, and the order of the steps, with a test site
first. [SETUP.md](SETUP.md) has the detail behind each step. Written Dec 4, 2026, for a launch
before January. Commands run on the server unless a step says otherwise; `<IPv4>` is its address.

## Recommendation

Run it on a **new Hetzner Cloud server of its own** in **Ashburn, VA** (Hillsboro, OR, if most
claimants are in the West), with the Docker setup already in this repo (the app, plus Caddy for
automatic HTTPS). Size: shared AMD, 2-3 vCPU, 4 GB RAM, 80 GB disk. Hetzner's list prices (from
its API, Dec 4, 2026; the console shows the exact price): CPX21 in Ashburn about **EUR 37.50 a
month**; the same class in Helsinki (CPX22) about **EUR 19.50**. Add 20% for Hetzner's daily server
backups and about EUR 5 a month for a Storage Box for off-site data backups. A server in Europe
works just as well technically (a little slower for US visitors); where claim data may be stored
is a question for counsel, and the privacy policy must say where it is. A test site holds only
test data, so it can run anywhere. Don't reuse the AI-agent server: claim data is personal information, and on a server
that runs nothing else, a problem in the other project can't expose it, nothing competes for the
web ports, and this site can be updated, rebooted and restored on its own schedule.

**Hetzner or GitHub?** Both, for different jobs. GitHub Pages and Cloudflare Pages can only hand
out fixed files (fine for the coming-soon page), but this site is a program that must run all the
time (it emails sign-in codes, takes uploads, keeps a database, answers Monday's webhooks), so it
needs a server. GitHub keeps the code, privately, and can later deploy updates automatically (step 10).

**Suggested dates.** Week of Dec 7: private repo, server, test site. Dec 10-18: the client tries the
test site while HighLevel is connected. Mon Dec 21 or Tue Dec 22: launch, before the holiday week
(fallback Mon Dec 28). Launch email-only (`SMS_ENABLED=false`): text-message registration (A2P
10DLC, SETUP.md section 10) takes weeks; SMS can be turned on later.

## What to have ready

- [ ] Logins: GitHub (admin on `v12marketing`), Hetzner Cloud (a new project, with your computer's
      SSH public key), Cloudflare (the `homedeliveryclaims.com` zone and its Pages project).
- [ ] Monday.com: integration user, API token and user id; board and column ids; claim form and
      payment form (SETUP.md section 5). Decide: test on a **copy of the claims board** (recommended).
- [ ] HighLevel (needed for launch): Private Integration Token, location id, verified sending domain
      and From address, settlement template id (reviewed by counsel), user id (SETUP.md section 6).
- [ ] `support@homedeliveryclaims.com` mailbox working (SETUP.md section 3); a password manager.
- [ ] Before launch: a Hetzner Storage Box, uptime and heartbeat monitors (e.g. UptimeRobot).
- [ ] Decisions: region, test address (`demo.homedeliveryclaims.com`), testers, launch date.

## Step by step

### 1. Move the code to a private GitHub repo

Create **v12marketing/homedeliveryclaims** on GitHub: **Private**, empty (no README). Ask the
engineer to push their current work first. Today the code is only on the public repo's branch
`claude/kind-franklin-plolmm` (pull request #1), not on `master`. On any computer with git:

```sh
git clone --branch claude/kind-franklin-plolmm https://github.com/v12marketing/google-ads-script-weather.git hdc-move
cd hdc-move
git subtree split --prefix=mhdclaims -b hdc-main     # just mhdclaims/, with its history
git push https://github.com/v12marketing/homedeliveryclaims.git hdc-main:main
```

All work continues in the new repo. A closed pull request still shows its code, so also make the
old repo private (Settings > General > Danger Zone > **Change visibility**; move the old Google Ads
`script` elsewhere first if it must stay public). No secrets were ever committed (checked Dec 4)
and security rests on `.env`, not on the code being secret. `coming-soon/` stays in the old repo.

### 2. Create the server, and DNS for the test site

- Hetzner console, **Create server**: Ashburn; image **Ubuntu 24.04 or 26.04**; type as above; your SSH
  key; tick **Backups**; name `hdc-prod`. Note its IPv4 and IPv6 addresses.
- **Firewalls > Create firewall**, applied to it. Inbound: TCP 22 (from your own IP if you can),
  TCP 80, TCP 443 and UDP 443 from anywhere. Docker's ports bypass the server's own firewall.
- Cloudflare, DNS > Records > Add record: A `demo` -> IPv4 and AAAA `demo` -> IPv6, both
  **Proxy status: DNS only** (grey cloud). Optionally CNAME `www.demo` -> `demo.homedeliveryclaims.com`,
  also DNS only: `setup-test-site.sh` then redirects it to the test site. Change nothing else until
  launch day.

### 3. Run the bootstrap script

From your computer, in a copy of the new repo (or paste the file into `nano` on the server):

```sh
scp deploy/bootstrap-server.sh root@<IPv4>:
ssh root@<IPv4> 'bash bootstrap-server.sh'
```

It installs updates, turns on automatic security updates (rebooting at 4:30 am when one needs it),
sets up the firewall and fail2ban, installs Docker from Docker's own repository, and creates the
user `hdc` (with your SSH key) and `/opt/hdc`. Safe to run again. If it says "Reboot needed": `reboot`.

### 4. Get the code onto the server

```sh
ssh hdc@<IPv4>
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C hdc-server
cat ~/.ssh/id_ed25519.pub
```

New repo > Settings > **Deploy keys** > Add deploy key: paste it, leave "Allow write access" off.
Then (answer `yes` to GitHub's fingerprint):
`git clone git@github.com:v12marketing/homedeliveryclaims.git /opt/hdc`

### 5. Put `.env` and `config/board.json` in place

From SETUP.md section 4; fill in the values as SETUP.md section 7 describes:

```sh
cd /opt/hdc
cp .env.example .env && chmod 600 .env
cp config/board.example.json config/board.json
cd deploy && docker compose build
openssl rand -base64 48     # -> APP_SECRET
openssl rand -hex 24        # -> WEBHOOK_SECRET
docker run --rm -it hdc-app:latest node dist/scripts/hash-password.js   # -> ADMIN_PASSWORD_HASH
nano /opt/hdc/.env
nano /opt/hdc/config/board.json
```

For the test phase: `DEMO_MODE=true` and `PUBLIC_BASE_URL=https://demo.homedeliveryclaims.com`;
`ADMIN_PASSWORD_HASH='scrypt$...'` in **single quotes**; `board.json` for the test copy of the board.
The `HIGHLEVEL_*` lines can stay empty: demo mode doesn't use HighLevel (see "The test site").

Caddy is set up for the main domain; point it at the test address (a local edit launch day undoes;
if `git pull` complains about it meanwhile: `git stash`, `git pull`, `git stash pop`):

```sh
cd /opt/hdc
sed -i 's/^homedeliveryclaims\.com {/demo.homedeliveryclaims.com {/' deploy/Caddyfile
sed -i '/^www\.homedeliveryclaims\.com {/,/^}/d' deploy/Caddyfile
```

### 6. Start it, check health, register the Monday webhooks

```sh
cd /opt/hdc/deploy
docker compose up -d --build
docker compose ps                     # app "healthy" within a minute
docker compose logs --tail 50 app     # "Server listening"; a missing setting is named here
curl -fsS https://demo.homedeliveryclaims.com/healthz          # {"ok":true}
docker network inspect hdc_default --format '{{.EnableIPv6}}'    # true
docker compose exec app node dist/scripts/monday-setup.js check      # must end "All checks passed"
docker compose exec app node dist/scripts/monday-setup.js webhooks
```

In a browser the padlock shows and `/admin` asks for the password (certificate trouble:
`docker compose logs --since 10m caddy`). Re-run `webhooks` after changing `PUBLIC_BASE_URL`,
`WEBHOOK_SECRET` or the board. Once HighLevel is connected (and `DEMO_MODE=false`), also run
`highlevel-setup.js check` the same way and set up its workflows (SETUP.md section 9).

### 7. Backups

Test data needs none; live data does. **Before launch**, as root, set up the nightly backup to a
Storage Box with the heartbeat alert exactly as in SETUP.md section 12 "Backups", and try one
restore. (Storage Boxes are in Germany and Finland; if counsel wants claim data kept in the US,
use a US storage provider for the off-site copy.) A one-off backup at any time:

```sh
cd /opt/hdc/deploy && umask 077
docker compose exec -T app node dist/scripts/backup.js --out - > ~/hdc-$(date -u +%Y%m%d-%H%M%S).tar.gz
```

### 8. Launch day: the main domain

On the server as `hdc`. This wipes the test claims so nothing from testing goes live (if you tested
on the real board, delete the test items there first):

```sh
cd /opt/hdc/deploy
docker compose exec app node dist/scripts/monday-setup.js webhooks --delete
docker compose down
docker volume rm hdc_data
cd /opt/hdc && git checkout deploy/Caddyfile && git pull
nano .env                  # PUBLIC_BASE_URL=https://homedeliveryclaims.com, DEMO_MODE=false, real HighLevel values
nano config/board.json     # the real claims board
```

Fresh `APP_SECRET` and `WEBHOOK_SECRET` values (step 5) are a good idea here. Then in Cloudflare:
(1) Workers & Pages > the coming-soon project > **Custom domains**: remove `homedeliveryclaims.com`
(and `www` if listed). (2) DNS > Records: delete any record still named `homedeliveryclaims.com` or
`www` (A, AAAA or CNAME; leave MX and TXT alone) and the `demo` and `www.demo` records; add, all **DNS only**:
A `@` -> IPv4, AAAA `@` -> IPv6, CNAME `www` -> `homedeliveryclaims.com`. (3) Wait until
`dig +short homedeliveryclaims.com` shows the server's IPv4. Then:

```sh
cd /opt/hdc/deploy && docker compose up -d --build
curl -fsS https://homedeliveryclaims.com/healthz
docker compose exec app node dist/scripts/monday-setup.js check
docker compose exec app node dist/scripts/monday-setup.js webhooks
docker compose exec app node dist/scripts/highlevel-setup.js check
```

Point the HighLevel workflows at the new webhook URL (SETUP.md section 9), work through the SETUP.md
section 11 launch checklist with a real test claim, and turn on backups and the uptime monitor.

### 9. Updating the app later

```sh
cd /opt/hdc && git pull
cd deploy
docker compose build --pull       # also picks up Node security fixes
docker compose pull caddy         # Caddy security fixes
docker compose up -d && docker compose ps     # wait for "healthy"
docker image prune -f
docker compose exec app node dist/scripts/monday-setup.js webhooks   # adds any new ones
```

Back up first if the release notes mention a database change. Monthly, as root:
`apt update && apt upgrade` (automatic updates don't cover Docker).

### 10. Later: automatic deploys from GitHub (optional)

A GitHub Actions workflow can run the tests on every push to `main` and, if they pass, log in as
`hdc` and run step 9. It needs its own SSH key (stored as a repository secret) and SSH reachable
from GitHub, which clashes with limiting port 22 to your own IP. Until then, step 9 by hand.

## The test site (demo mode)

Every message to a claimant goes through HighLevel: the emails and texts, the 6-digit sign-in code
that opens a claim page, and the settlement document for e-signature. Until the HighLevel account is
connected, the test site runs in **demo mode**: a stand-in for HighLevel
(`src/adapters/highlevel/demo.ts`) sends nothing and keeps everything instead, so a whole claim can
be tried from the claimant's side without it.

**Turning it on.** In `/opt/hdc/.env` (step 5):

```sh
DEMO_MODE=true
PUBLIC_BASE_URL=https://demo.homedeliveryclaims.com
```

The `HIGHLEVEL_*` lines can stay empty (or keep placeholders): demo mode doesn't use them. Start it
as in step 6; `docker compose logs app` then says `DEMO_MODE=true: test site`. The app refuses to
start with `DEMO_MODE=true` when `PUBLIC_BASE_URL` is `homedeliveryclaims.com` or
`www.homedeliveryclaims.com`, so these settings can't go live by mistake. The Monday side is real:
use the copy of the claims board, with its webhooks registered (step 6).

**What testers see.**

- A banner on every page (public site, claim page, admin): "Test site: no real emails or texts are
  sent. Use test details only."
- Signing in: after **Email me a code**, the code screen shows the code itself ("Test site: your
  code is 123456"). As on the live site, it only works in the browser that asked for it; but here a
  claim link alone is enough to open the claim, one more reason to use test details only.
- At the bottom of the claim page, **Test site: messages sent for this claim**: every email and
  text that claim's claimant would have had, newest first, with their links (the claim page, the
  payment form) clickable. Only that claim's, and only once the browser is verified.
- Settlement: setting a claim to Settlement offered "sends" the document. **Open the settlement
  document** on the claim page (also linked in the messages) opens a stand-in signing page with the
  claimant's name, the claim number, the amount and placeholder wording. **Sign (test site)** does
  what HighLevel's "document signed" webhook does: the signature is checked, the board moves to
  Settlement signed with an update on the item, and, once Monday reports that change, the claimant
  is sent the payment form link. **Decline** takes the declined path: an update on the item and a Monday
  notification to the claim's adjuster, about 10 minutes after the document was sent (as with
  HighLevel).
- `/admin` has an **Outbox** tab: everything kept, newest first, with sign-in codes and claim links
  in full, a filter by claim number and links to each claim's admin page. "Manage your claim"
  emails a link only there, so whoever has the admin login reads it to the tester (or copies the
  claim link from the Monday item).

Not covered by demo mode: replies to our emails and texts, STATUS texts, HighLevel's own delivery
(sending domain, spam folders) and the real settlement template. Those need HighLevel.

**Switching the test site to HighLevel.** Once HighLevel is connected (SETUP.md section 6): put the
real `HIGHLEVEL_*` values in `.env`, set `DEMO_MODE=false`, `docker compose up -d`, run
`highlevel-setup.js check` and set up the workflows (SETUP.md section 9). Test with new claims from
then on: claims made in demo mode point at the stand-in's contacts and documents, which HighLevel
doesn't know.

**Plan:** open `demo.homedeliveryclaims.com` to the client next week in demo mode, on a copy of the
claims board. Connect HighLevel in parallel, then switch the test site to it (`DEMO_MODE=false`) for
one full end-to-end run before launch day. Anyone who finds the test address can open it: use test
data only.

## Cloudflare settings

**Use "DNS only" (grey cloud) for every record that points at the server: `demo` now, `@` and
`www` on launch day.** Visitors then reach Caddy directly, and Caddy gets and renews its own free
Let's Encrypt certificate. Nothing else to set up. Why not "Proxied" (orange cloud):

- The app limits sign-in-code requests and admin password attempts per visitor address, taken
  only from Caddy (`deploy/Caddyfile` lines 8-13). Behind Cloudflare every visitor arrives from a
  Cloudflare address, so strangers share one limit and can lock each other (and you) out.
- Cloudflare's free plan rejects uploads over 100 MB, the app's own limit per upload, so the
  biggest photo batches would fail.
- Certificate renewals can fail behind the proxy, and claim data would be decrypted at Cloudflare.

Set SSL/TLS > Overview to **Full (strict)** once (it doesn't affect DNS-only records): if a record
is ever proxied, **Flexible** would reach the server over plain HTTP, Caddy would redirect to HTTPS
and the page would loop ("too many redirects"). **Error 522** means Cloudflare couldn't reach the
server behind a proxied record (it is down, a firewall blocks 80/443, or the record points at the
wrong machine). No Cloudflare Origin Certificate on the server; if the zone has CAA records, one
must allow `letsencrypt.org`.

**The recent 522 on the main domain.** The main domain is proxied to Cloudflare Pages, so a 522
there means Cloudflare tried a server that didn't answer: most likely the `@` record was edited, or
an A/AAAA record was added on `@` instead of `demo`. Check now: DNS > Records shows exactly one
record named `homedeliveryclaims.com` (the CNAME Pages created, Proxied), and Workers & Pages > the
project > Custom domains shows the domain as Active. Until launch day the test site lives only on
`demo`, DNS only.
