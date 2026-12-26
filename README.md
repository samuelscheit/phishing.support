# [Phishing Support](https://phishing.support/)

![Phishing Support — Forward phishing. We take it down.](public/social-banner-4k.png)

Phishing Support analyzes suspicious websites and emails, reports confirmed abuse to the relevant providers and checks what happened afterward. Each case keeps its evidence, provider replies and independent site checks together.

## Try it locally

Install the locked dependencies once with Bun 1.4.2 (`bun install --frozen-lockfile`). From the project root, run the offline demo with one command.

```sh
bun --no-env-file run demo
```

Open the loopback address printed in the terminal. Replay an interrupted email without losing its case, compare a provider’s reply with the next site check, and edit a draft in two tabs. The demo uses temporary SQLite data and synthetic cases. Delivery is disabled. Press Ctrl+C to stop and remove the temporary data. See the [walkthrough](docs/operations/demo.md) for what the demo runs.

## Submit a live report

Use the [public form](https://phishing.support/) to submit a link or upload one or more `.eml` files. You can also forward mail as an attachment to `report@phishing.support`. **Live submissions can create public cases and trigger automatic reports to providers.** Submit only material you can share publicly.

Keep your receipt. It distinguishes the address you submitted from the page that was actually checked. A site may already have a case for a different path. If your exact link has yet to be visited, you can request a check while keeping the existing case. Uploading a saved MHTML page and requesting a fresh visit are separate actions.

**Optional case updates** go to an address you provide and verify separately. The service never infers a subscriber from the original message’s headers. Confirm within 24 hours. A verified subscription lasts up to 365 days and can be canceled using the unsubscribe link. Updates cover verified removal, changes in verification, confirmed returns of harmful content and corrections. An unfinished visit can prompt a request for optional context after automatic retries end. Subscribing has no effect on provider reporting.

## Run the application

| Command | What runs |
| --- | --- |
| `bun run dev` | Next.js development server. It can write cases to the configured database. Background processing needs a separate worker. |
| `bun src/worker.ts` | A standalone worker that can contact external services and send mail. Use the same on-disk database and environment as the web process. |
| `bun run build` then `bun run start` | The production server applies migrations, starts the web app and supervises a child worker. Set `DISABLE_EMBEDDED_WORKER=true` on the server if you run that worker separately. |

The live application requires a persistent `DB_FILE_NAME` shared by both processes. Store the database and its adjacent `blobs/` directory on the same volume. The [Compose configuration](docker-compose.yml) uses `/app/data/phishing_reporter.sqlite` and an external Browser Fabric network. Set `NEXT_PUBLIC_SITE_URL` to the canonical HTTPS origin. Model analysis uses `OPENAI_API_KEY`, with `OPENAI_API_BASE_URL` and `OPENAI_MODEL` selecting the endpoint and model. See [Browser Fabric](#browser-fabric) and [mail configuration](#mail-configuration) for those integrations.

**Before upgrading**, follow [Back up and restore case evidence](docs/operations/backup.md). A database copy alone omits the files it references, including original email inputs and reviewed filing documents. Verify the backup and restore it offline into a new directory before relying on it.

## Operate the queue

Sign in at `/login` using `OPERATOR_PASSWORD` (at least 16 characters). Browsers receive a signed session cookie. Programmatic operator requests can also use HTTP Basic authentication.

| Operator page | What to check |
| --- | --- |
| `/operator/approvals` | The inbox separates decisions that need a person from scheduled work. Review disputed ownership, held reports, corrections, provider questions, unmatched receipts and drafts. A verified delivery to one provider can leave another route unresolved. |
| `/operator/campaigns` | Review connected sites, earlier filings for each authority and the new sites eligible for a supplement. |
| `/operator/health` | Inspect the supervised worker’s heartbeat, last successful poll, oldest eligible job, busy slots, pauses and optional task failures. A standalone worker has no heartbeat connection to the web process. |
| `/operator/provider-feedback` | Compare requests for more evidence, replies and observed removals by provider, role, channel, allegation and target type. A UTC change date splits comparable deliveries before and after the change. |
| `/operator/retries`, `/operator/watches`, `/operator/brands` | Inspect retried cases, monitor watched entry points and maintain verified reporting channels for impersonated brands. |

If the queue cannot start, the worker exits so its supervisor can restart it. Optional listeners and maintenance tasks report their own startup failures. Use the [worker health guide](docs/operations/worker-health.md) to distinguish a stalled lane from an intentional pause or an idle queue.

Review individual provider questions in the inbox. Preview the recipient, thread, subject and final reply before approving it. When a provider’s receipt is uncertain, verify delivery. Closing a verification task records an operator decision without resending the original submission.

## Browser Fabric

Live browser operations run through Browser Fabric. Local browser tests use the
fixture browser described in [Contributing](#contributing). Fabric owns the browser
process, browser profile, egress policy, captcha solver, and the ephemeral
CDP capability; the application retains only the report workflow and evidence
logic.

Browser Fabric runs one private `fabric-cdp-relay` for the Phishing Support
trust boundary. It is an internal transport bridge for Rebrowser Puppeteer,
Patchright and the browser task agent. The relay owns the per-principal Basic
credential for both the narrow browser-session lifecycle API and WebSocket
upgrade, so the application receives no Fabric credential. Every CDP client
receives only an opaque route such as
`ws://fabric-cdp-relay:8085/v1/cdp/browser-session_<id>`; the relay looks up
the short-lived Fabric capability through the authenticated Fabric edge and never exposes it, a raw browser
port, VNC, or a caller-selected upstream.

Every session uses Fabric's one browser runtime, `chrome`, and asks for the
headful recipe `recipe_chrome@1` (Chrome on a private X display): phishing kits
and provider forms cloak headless browsers. That recipe uses Fabric's
`default` profile family and its `challenge_captcha-solver@1` challenge set:
the llm-captcha guardian, which solves Turnstile, reCAPTCHA v2 (checkbox and
image grid with a vision model, falling back to DeathByCaptcha configured
inside Fabric), hCaptcha, Tencent TCaptcha, Aliyun and GNAME sliders, kits'
drag-to-verify sliders, DataDome and press-and-hold checks, and publishes its
progress as `data-captcha-state`/`data-captcha-detail` on the top document.
This app holds no captcha credentials. Fabric selects
the challenge set through the recipe, not per session: another set (for example
`challenge_manual-handoff@1`) needs a deployment-catalog recipe that names it,
set as `FABRIC_RECIPE_REF`.

For the Fabric connection, configure `FABRIC_API_URL` and `FABRIC_PROJECT`.
The application validates versioned references such as `name@1`. The standard
settings below use the internal relay and the default profile.

```text
FABRIC_API_URL=http://fabric-cdp-relay:8085/v1
FABRIC_PROJECT=project_...
FABRIC_BROWSER_RUNTIME=chrome
FABRIC_PROFILE_REF=profile_default
FABRIC_RECIPE_REF=recipe_chrome@1
FABRIC_ARTIFACT_POLICY_REF=artifact-policy_standard-30-days@1
FABRIC_TTL_SECONDS=900
```

Egress is split per browser session. Sessions that open attacker-controlled
phishing pages (the default) use `FABRIC_PHISHING_EGRESS_POLICY_REF`, default
`egress_tor@1` (Tor). Sessions that talk to abuse portals and provider
dashboards (provider-form tasks, Cloudflare reporting) use
`FABRIC_REPORTING_EGRESS_POLICY_REF`, default `egress_direct@1`. A page that
cloaks Tor and datacenter visitors is captured again through
`FABRIC_RESIDENTIAL_EGRESS_POLICY_REF`, default `egress_residential@1`. A
provider form whose server refuses datacenter visitors opens on the residential
exit too (`egress` of `openBrowserForm`): GoDaddy's Legal Portal, whose
reCAPTCHA v3 threshold refuses every token from the server IP.

Fabric has no residential built-in: the residential exit is a policy of the
Fabric deployment catalog (`FABRIC_CATALOG_FILE`, see Fabric's
`docs/catalog.md`) plus an egress-sidecar entry whose listener forwards to the
operator's exit (for example a Tailscale exit node behind an HTTP proxy):

```json
{
  "version": 1,
  "egressPolicies": [
    {
      "name": "residential",
      "routes": {
        "document": { "kind": "proxy", "proxyRef": "residential", "protocol": "http" },
        "api": { "kind": "proxy", "proxyRef": "residential", "protocol": "http" },
        "websocket": { "kind": "proxy", "proxyRef": "residential", "protocol": "http" },
        "static_asset": { "kind": "proxy", "proxyRef": "residential", "protocol": "http" },
        "browser_download": { "kind": "proxy", "proxyRef": "residential", "protocol": "http" }
      }
    }
  ]
}
```

with the sidecar entry `{ "ref": "egress_residential@1", "defaultListenerId": "residential" }`
and a `residential` listener whose upstream secret names that exit.

### Browser task agent

Site visits and provider abuse forms are driven by the browser task agent
(`@browser-fabric/task-agent`, installed from the `browser-fabric` git
dependency): an LLM that works a Chrome tab over raw CDP until its goal is
done and finishes with a result checked against a JSON schema. It runs inside
this application; a site visit attaches it to the capture's own Fabric browser
and tab (the capture's second relay connection), and a provider form leases its
own disposable browser on the reporting egress, released when the task ends and
cancelled when it is interrupted.

The model is the app's own: `OPENAI_MODEL` with `OPENAI_API_KEY` and
`OPENAI_API_BASE_URL` (an OpenAI-compatible endpoint such as OpenRouter, where
the model id may itself contain a slash: `anthropic/claude-sonnet-4.5`). A
provider-form task takes at most 40 model turns, a site visit 60. The credential-shaped synthetic
values of a visit (password, card number, one-time code) are passed as
`{{secret:NAME}}` placeholders: they reach the page and the network recording
but never the model, its step log, or the stored record. A task may be given
files (`runFabricBrowserTask({ files })`): only then is the agent's `upload`
tool offered, and only for those files. The agent's upload names a path on the
machine running it, which a remote Fabric browser cannot read, so the files are
staged in a private directory here and the task's CDP connection answers
`DOM.setFileInputFiles` itself, setting the staged bytes on the page's file
input (`src/lib/browser/task/uploads.ts`): the input the agent named (`objectId`),
or the input of the file chooser its upload opened by clicking an "Add file"
control or drop area (`backendNodeId`). A file input styled out of sight, as
Zendesk's transparent one over its drop area, is listed by its label or the
area holding it. A generic provider-form run is given
the report's original PNG/JPEG screenshots (at most 3, 5 MiB each); their
immutable references are in the run payload and their names in the task's
report payload (`evidenceFiles`), and their bytes are re-verified against
those references before the browser is leased. An exfiltration-backend report
carries the confirmed page's screenshot (`lure-page.png`) like the other
linked-host reports, since forms such as Squarespace's require one.

A provider-form task is durable at one boundary: its run moves to
`task_started`, with the Fabric session ID, before the agent touches the
provider's page. A finished task settles the route: a `done` result whose
submission contract (`src/lib/abuse/portal/output_validation.ts`) passes is
`submitted`; a result that fails the contract, or an agent asking for something
it does not have (a login, a verification code) is `needs_human`; anything else
is `failed`. A run found in `task_started` after a restart or a fenced job is
`unknown_external_state` and its browser is cancelled, because the form may
have been submitted.

Do not add the Fabric principal password, `BROWSER_REMOTE_DEBUGGING_URL`, Chrome/Xvfb,
VNC/noVNC, a local profile volume, or a capability-bearing CDP URL back to this
deployment. No captcha is solved in this app: Browser Fabric runs a solver
(llm-captcha) in every browser it hands out, which passes Turnstile,
reCAPTCHA v2, hCaptcha, Tencent's and Aliyun's sliders, GNAME's slider and
kits' drag or hold checks, and publishes its progress on the top document as
`<html data-captcha-state="solving|solved|failed" data-captcha-detail="…">`.
`src/lib/browser/captcha_state.ts` waits on that state. Providers that file
over HTTP behind a reCAPTCHA or Turnstile (Tucows, NameSilo) take the token
from their form page in a Fabric browser before the durable marker
(`providers/kit/captcha.ts`); Tencent, Newfold, GNAME, Google Cloud and the
Alibaba Cloud login wait for the solver in the page that files or logs in.

## Cloudflare abuse reports

Cloudflare phishing reports use the authenticated dashboard API at
`https://dash.cloudflare.com/api/v4/accounts/{account_id}/abuse-reports/abuse_phishing`.
Patchright logs in through Fabric's reporting (direct) egress before the durable
submission marker. The dashboard's `x-atok` and `vses2` credentials are cached in
the application database, never in report payloads or audit events. Configure:

```text
ABUSE_CLOUDFLARE_ACCOUNT_ID=<32-character account id>
ABUSE_CLOUDFLARE_LOGIN_EMAIL=<dashboard login email>
ABUSE_CLOUDFLARE_LOGIN_PASSWORD=<dashboard login password>
URLSCAN_API_KEY=<urlscan.io API key>
```

Login is single-flight through `abuse_locks`. A report POST is never replayed on
network errors, 5xx, or missing confirmation. Only an explicit HTTP 403/code 9300
session rejection permits one refreshed login and one new POST; a failed login
or rejected fresh session requires human intervention. Success requires both
`result: "success"` and an `abuse_rand` receipt. The public bearer-token API is
not used because this account lacks its abuse-reports entitlement.

The `link_campaign` job compares indicators such as data destinations,
payment receivers and the kit’s own code (scripts and hidden-frame documents the live capture received, at
least 1 KiB, not a CDN or published library file). A site captured before
captures recorded those files gets them from a urlscan.io scan of the site
whose page text matches our analyzed page (a down, parked or replaced site's
later scans do not); Cloudflare's `/cdn-cgi/` files never count. Each campaign
is then searched on urlscan.io for further copies of that code
(`search_campaign_kits`, in a worker lane of its own): daily while it finds new
sites, weekly after 14 quiet days, and no longer after 60; a site linked into a
campaign whose search ended starts it again. Only code an original report's
site holds, or two confirmed sites share, is searched, and the search skips a
hash urlscan shows on more domains than one kit plausibly runs on (a shared
library). urlscan's quota running out puts a backfill or search off until it
resets; it never ends one. Each new domain opens as a normal website submission, and the
ordinary capture and classifier still decide whether it is reportable. Every
confirmed site is linked again once when `CAMPAIGN_RULES_VERSION`
(`src/lib/campaign/sweep.ts`) is raised, and on `POST
/api/operator/campaigns/rebuild`. `URLSCAN_API_KEY` enables the authenticated
quota (1,000 searches a day); without it the same bounded searches use
urlscan.io's anonymous quota.

When Cloudflare explicitly names a hosting-provider abuse mailbox in a reply,
the worker additionally validates matching ASNs through RIPEstat, performs a
bounded sweep of public IPv4 addresses, and reports only servers that both
present the phishing domain's certificate and return an exact captured kit-file
hash through the normal durable email route. Sibling domains found by the
all-case search are included in that host report only after the swept origin
also presents their certificate.

Before the sweep, the domain's passive-DNS history (`src/lib/network/passive_dns.ts`;
VirusTotal's `resolutions`, one request per host for the domain, its site and
the site's `www`, with `VIRUSTOTAL_API_KEY`) is checked: addresses inside the
host's validated networks get the same certificate and kit-byte proof, and a
match skips the sweep, so the report goes out in seconds. Addresses outside
those networks (Cloudflare's own) are ignored. In-network addresses that no
longer serve the site are kept in the snapshot and evidence as unverified
history; the most recent one of the domain itself, last seen at most 14 days
before Cloudflare named the host, is given as the source IP to hosts that
file by address (DigitalOcean's form and XARF), labelled historical and
unverified. A missing key, quota (4 requests a minute, 500 a day on the
public key) or outage is recorded in the snapshot's errors and the sweep runs
as before.

Most proxied sites never get a host named (Cloudflare's checker is cloaked,
or it forwards without naming one), so the worker also finds the server
itself (`src/lib/abuse/origin/discovery.ts`, job `discover_origin_host`). It
runs once per reported domain when a liveness check finds it served only
from a proxy's addresses (Cloudflare, Qrator, DDoS-Guard, … as
`src/lib/network/cdn.ts` names them), and at worker start for every such
domain reported before. Cloudflare's own platforms (`trycloudflare.com`
tunnels, `workers.dev`, `pages.dev`, `r2.dev`) have no server and are
skipped. Candidates come from free sources only: passive DNS (VirusTotal,
spaced to its 4 requests a minute; out of quota with nothing found, the run
repeats after 6 hours, three times at most), the current DNS of names that
skip the proxy (`mail.`, `cpanel.`, `direct.`, `origin.`, …, the MX hosts
and SPF `ip4`/`ip6`/`a`/`mx`), and the addresses other sites of the same
campaign are served from directly. A proxy's own and non-public addresses
are never candidates. Each candidate is asked for the reported page directly
(`Host` and SNI set, HTTPS then HTTP), from the server like liveness checks,
and counts only when it answers itself, not through a proxy, with what the
case captured: the page (masked body or template) or a distinctive kit file,
byte for byte. A proven server is described by Censys, its host's abuse
contact is resolved from its address, and it is reported exactly like a host
Cloudflare named, with the request, response hash and matches in the mail and
in `origin-host-evidence.txt`; its location becomes the server country in the
referral dossier. Every run is kept as an `origin.discovery` event.

Censys' host lookup (`CENSYS_API_TOKEN`, a Platform API token; the free tier
answers only `GET /v3/global/asset/host/{ip}`, its searches are never used)
gives the server's location, network, services and other names on it. Censys
refuses the production server's addresses, so its requests leave through
`CENSYS_PROXY_URL`, a SOCKS5 exit (`socks5://fabric-residential-exit:1055`,
the Fabric residential exit). Without a token, or when Censys refuses or the
exit is down, the snapshot records why and the server country comes from
RIPEstat's geolocation instead.

Account logins of providers (Cloudflare's dashboard, Alibaba Cloud's Reporting
Center) share one session machine (`src/lib/abuse/providers/login_session`):
sessions are stored in `provider_login_sessions`, one login runs at a time
across processes, and a failed login is not retried for a while so the account
is never locked out.

## Alibaba Cloud abuse reports

Alibaba Cloud's abuse mailboxes (`domainabuse@service.aliyun.com`,
`infosec@service.aliyun.com`, and `abuse@alibaba-inc.com` from its IP space's
RDAP records) are its fallback for reporters who cannot log in. Routes to them
file the report in the Reporting Center (`report.alibabacloud.com`, "Illegal
Information Reporting") instead of mailing it. Every form there needs a logged-in
Alibaba Cloud account, so:

- Patchright logs in through Fabric's reporting egress. From a browser Alibaba
  does not know, it mails a code to the account address, which is the service
  mailbox; the login reads it over IMAP (`IMAP_*` must be configured).
- The console's cookie jar and CSRF token (`SEC_TOKEN`) are stored as a login
  session. Alibaba issues them as browser-session cookies, so a persistent
  browser profile would lose them on every browser restart; the stored jar is
  reused until the console answers `ConsoleNeedLogin`, which logs in once more.
- The report itself is plain HTTP against the console API (`/data/api.json`,
  product `abusereport`): the screenshot goes to Alibaba's OSS through
  `UploadFileByName` before the durable submission marker, then
  `GetCrossRegionExist` and `SubmitReportTask`. The task ID from
  `ReportTaskList` is the receipt, and `GetReportStatus` is polled as the
  report's correspondence.

```text
ABUSE_ALIBABA_CLOUD_LOGIN_EMAIL=<Alibaba Cloud international account email>
ABUSE_ALIBABA_CLOUD_LOGIN_PASSWORD=<its password>
```

## AWS abuse reports

AWS answers mail to `trustandsafety@support.aws.com` (and `abuse@amazonaws.com`)
with a pointer to its web form, so routes to them file the report through the
form's API instead: one unauthenticated JSON `POST` to
`api.support.aws.amazon.com/v1/contacts/report-abuse-v2` (no login, cookies or
captcha; the signed-in console form sends the same request).

- One `web_content_events` entry per observed URL (at most 10, each at most 1024
  characters), timestamped at filing time to the minute; `phishing` or
  `malware-website` as the abuse type. The form takes no files, so the comments
  link the case page with the screenshots, and never contain `<` or `>`.
- The reporter is the service identity. The `tracking_id` is
  `PS-<case tag>-R<route id>`, also the run's receipt: AWS's case mail
  ("Your AWS Abuse Report [P01M7…]", from `trustandsafety@support.aws.com`)
  quotes the comments, so it names the route. That mail is a human reply that
  can ask for more information, and goes through the regular reply classifier.
- The request carries the service's desktop-browser User-Agent and the form's
  `referer`: API Gateway denies every other client (no UA, `Bun/…`, curl,
  axios, bare `Mozilla/5.0`, `HeadlessChrome`) with
  `403 {"message":"Forbidden"}` before any handler runs (probed 2026-11-22;
  Bun's default UA caused the 2026-11-20 failures). No login is needed.
- A 400, 413 or 422 means nothing was filed, and so do that 403 (typed
  `x-amzn-errortype: ForbiddenException` or with that exact body) and the
  handler's per-address limit,
  `429 {"errorMessage":"You have reached your request limit, please try again later"}`.
  Any other failure after the durable marker is ambiguous and is never
  retried. AWS has no API to look a report up, so status arrives only by that
  mail.
- A report the form refused goes to the route's mailbox as a plain abuse mail
  (`emailFallback`). AWS's "use our web form" answer to it leaves that route
  awaiting a reply; it never starts the generic portal agent.
- `repairAwsForbiddenRoutes()` (`src/lib/abuse/providers/aws/forbidden_repair.ts`)
  settles routes left in `unknown_external_state` by that 403 before it was a
  refusal as `provider_rejected` and mails them; rerunning it changes nothing.

## Registrar and host abuse forms

These providers answer mail to their abuse mailbox with "not monitored, use our
form" (seen in replies from 2026-10/11), so routes to those mailboxes, and
for registrars to their IANA registrar ID, file through the form instead. Each
is a pinned provider under `src/lib/abuse/providers/<name>/`; research with the
captured requests is in `docs/providers/`.

| Provider | Mailboxes / registrar IDs | Channel |
| --- | --- | --- |
| Tucows / Enom (`tucows`) | domainabuse@tucows.com, abuse@enom.com; 48, 69 | bullwark.tucows.com: Turnstile (Fabric browser preflight), mailed code, multipart form, plain HTTP |
| PublicDomainRegistry (`publicdomainregistry`) | abuse-contact@, abuse@publicdomainregistry.com; 303 | WordPress form behind Cloudflare + Turnstile, in a Fabric browser |
| Microsoft (`microsoft`) | abuse@microsoft.com, cert@microsoft.com | unauthenticated JSON API `api.msrc.microsoft.com/report/v3.0/abuse` |
| GoDaddy (`godaddy`) | abuse@godaddy.com; 146 | Abuse API (`GODADDY_ABUSE_API_KEY`/`_SECRET`) once GoDaddy enables the key, otherwise the Legal Portal form (reCAPTCHA v3 in the page) |
| Newfold: Bluehost, Web.com, Network Solutions, Register.com, Domain.com (`newfold`) | abuse@bluehost.com, abuse@unifiedlayer.com, iarpoc@newfold.com, net-eng-team@newfold.com, domain.operations@web.com; 2, 9, 886 | newfold.com/abuse behind Cloudflare, reCAPTCHA v2 passed by Fabric's solver in the filing page |
| Dynadot (`dynadot`) | abuse@dynadot.com; 472 | form behind Cloudflare + Turnstile, in a Fabric browser |
| Juming (`juming`) | ymn@juming.com; 3758 | jubao_dyjb.htm in a Fabric browser: its own slider (captcha-sdk, passed by Fabric's `juming-slider` adapter) before a mailed code; the required contact phone is `ABUSE_REPORTER_PHONE` (E.164), without which the route waits for a person |
| Name.com (`name_com`) | abuse@name.com; 625 | Zendesk form behind Cloudflare + Turnstile and a CSRF handshake, in a Fabric browser |
| GNAME (`gname`) | complaint@gname.com; 1923 and its sibling accreditations | www.gname.com/abuse: slider passed by Fabric's solver, then a mailed code. GNAME mails codes only to mainstream mail providers, never to `support@phishing.support` or another custom domain, so the form runs only with `GNAME_REPORTER_EMAIL`; without it GNAME's domains get mail to complaint@gname.com. GNAME's code cooldown ("send after N seconds") is waited out; the description fits 1000 as GNAME counts it (HTML-escaped) and preserves the case URL; initial submissions upload up to 15 screenshots plus visual technical-evidence cards (`pics`) and, for `lx=7`, a clickable evidence-dossier PDF (`files.zmwj`); its "under review, please do not submit it again" answer settles as a duplicate; supplement-material requests naming an `/abuse/token/...` link are answered through GNAME's supplement form (`lyts_bcxx`) with screenshots plus a clickable PDF statement (when documents are accepted) or rendered PNG evidence sheets alongside best-effort `sm` text and clickable `files.zmwj` PDF (falling back to `pics`-only on refusal) on image-only `ymjt` forms |
| DigitalOcean (`digitalocean`) | abuse@digitalocean.com | unauthenticated multipart POST `inbound.digitalocean.com/contact_forms/abuse_reports` (201 kept, 422 refused); Source IP only when known; XARF mail when the form does not file it |

- Browser forms share `providers/kit/browser_form.ts`: a Fabric session on the
  reporting egress that passes the Cloudflare challenge, waits for the
  Turnstile or reCAPTCHA token the browser's solver passed, and
  sends the filing request from inside the page so its clearance applies.
  Everything before the one filing request files nothing and is retried safely.
  Patchright evaluates in an isolated world that shares the DOM but not the
  page's JavaScript: only probes of the page's own script state (`readGlobal`,
  `evaluate`, e.g. GoDaddy's `grecaptcha`, PublicDomainRegistry's upload
  nonce) run in the page's world; DOM probes stay isolated.
- Forms gated by a mailed code (`providers/kit/mailed_code.ts`) hold their
  code mailbox, per provider, from the code request until the filing request
  (`codeMailbox`, `providers/kit/exclusive.ts`): a second run meanwhile would
  meet a cooldown or void the first code, so it waits in the queue without
  spending an attempt. Each code mail is read by one run only (claimed in
  `abuse_locks`), and a provider's refusal of the code it was given files
  nothing: the run retries with a fresh code (`codeRefusal`).
- Every report's free text starts with `Reference: PS-<case tag>-R<route id>`
  (`providers/report_reference.ts`); it is the receipt unless the provider
  returns its own case ID, so provider mail quoting it reaches its route as a
  reply for the regular classifier.
- A provider definition with `emailFallback` still mails its mailbox when the
  direct submission settles without filing (refused, `needs_human`, or nothing
  to draft): a sibling `email-fallback:<route key>` email route with the same
  snapshot and route files. `format: "xarf"` sends an XARF v4 report
  (`src/lib/abuse/mail/xarf.ts`, validated with `@xarf/xarf`):
  `multipart/report; report-type=feedback-report` with the text, a
  `Feedback-Type: xarf` part and `xarf.json` carrying the evidence. A
  "use our form" reply to a mailbox a provider owns never starts the generic
  browser agent; Cloudflare origin-host disclosures to such a mailbox go
  through the provider too.
- A spam or captcha verdict from a form files nothing and settles the route as
  `needs_human` rather than refused. Namecheap's Phishing Reports API and
  GoDaddy's Abuse API were requested by mail on 2026-11-20 (GoDaddy account
  757262365, credentials in the deployment environment).

## Reporting pipeline

The worker processes durable intake and reporting jobs. The website form posts to `/api/submissions/website`. Keep both `stream_id` and `receipt_id` from its response to return to `/submissions/<stream_id>?receipt=<receipt_id>`. The email form posts to `/api/submissions/email` and returns a result per file.

Before acknowledging an email, the application stores the private source and commits its reference, the case and an analysis job together. The mailbox listener records each attachment separately by mailbox, UID validity, UID and item number. Replaying a partially accepted message resumes missing items. Duplicate input retains the existing case and provider history. A failed link can be retried without reclassifying the email or refiling successful reports.

- A **website** confirmed as phishing becomes a report targeting the captured host, with the URL and archive screenshot as evidence.
- A reported website is **visited** the way its victim would go through it: the browser task agent enters only unique synthetic values (at most ten form submissions) while an application-owned CDP recorder captures requests and downloads over the same Tor-egress Fabric session. An endpoint becomes reportable only when it actually receives a probe value; unrelated third parties and same-site requests are excluded. Telegram bots and Discord webhooks are modeled as service accounts rather than falsely reporting the shared service's registrar or hosting network. Telegram receives an abuse email after a read-only `getMe` identity lookup; Discord evidence is retained as `needs_human` because its supported report flows do not accept webhooks. Attacker-owned collector domains use the normal registrar/hosting resolver.
- An **email** confirmed as phishing becomes a report with two targets: the message itself (filed with Netcraft's mail API) and the public IP of the first external `Received` hop, whose RDAP/WHOIS abuse contact receives the recipient-redacted `.eml`. Each accepted link has a website receipt. Failed handoffs remain visible for retry.
- When an ordinary sign-in page is suspected of impersonation and the brand ownership check is unavailable, the worker holds that site unless independent evidence supports reporting it. It checks again after two minutes and then ten minutes later. Verified ownership can clear the case. An unresolved dispute needs an operator’s decision.

The resolver chooses provider routes for each target. Each route keeps its own delivery attempts, receipts, replies and follow-ups. An open report can cover several visits to the same site, including different paths. Shared hosting platforms with separate tenants use the [site grouping rules](src/lib/website/visit_queue/site_group.ts). The case’s Reports tab keeps individual outcomes visible.

**Corrections** preserve the scope and ownership finding the operator reviewed. Check delivery separately for each provider. A withdrawal can be pending, sent, unconfirmed, failed or waiting on manual action. Sending the correction does not confirm that a provider reinstated anything.

### Reading outcomes

A provider may acknowledge receipt or say it acted. Independent checks distinguish a suspended site, a visible CDN warning, disabled data collection and a sustained outage. A sustained outage needs at least three consecutive failed reachability checks spanning at least 72 hours. Blocklisting and partial protection are shown separately. A responding address alone cannot establish that the harmful content returned.

The [provider statistics page](https://phishing.support/providers) counts a successful resend once and excludes pending, bounced and undelivered routes from delivered totals. The separate protection measure counts each confirmed primary website incident once, including failed deliveries. On day eight, it uses the latest checks in the 24–30 hour and 168–192 hour windows after the first report. Both must show protection with no confirmed recurrence between them. Missing or inconclusive checks stay in the denominator. The withdrawal rate counts false-positive withdrawals per 1,000 externally delivered website and email incidents, excluding duplicate merges.

The operator feedback comparison uses a different clock. It follows each delivered route for seven days after its first delivery. Choose a change date to compare mature deliveries on either side. Small samples suppress rates and medians. These observations cannot establish which provider acted or whether a particular change caused an improvement.

### Provider routing

A mailbox route reports to one abuse contact at a time; the target's other published contacts are its `fallbackContacts`, tried in order when a mailbox fails for good (`routeToNextContact` in `src/lib/abuse/worker/mail.ts`). For a domain they are the registrar's and WHOIS contacts. For an IP address (or a domain's hosting address) they come in this order (`src/lib/abuse/resolver/ip.ts`): the allocation's abuse contact (RDAP, else its port-43 WHOIS); those of up to four less-specific objects above it, found by asking RDAP for the prefix just larger than each range; the BGP-origin ASN's; and the abuse contact of the origin's dominant upstream transit provider (RIPEstat `asn-neighbours`, the left neighbour in the most paths). Registry mailboxes (APNIC, RIPE NCC, ARIN, LACNIC, AFRINIC) are never used: the RIRs do not investigate abuse. A mail to an upstream says which customer AS and prefix the address belongs to and which of its mailboxes bounced.

Capture sessions explicitly request two external CDP connections: the capture's own client and the visiting agent. Every other Fabric session remains single-client. Network captures are capped at 2,000 requests, 256 KiB per value, and 10 MiB total.

Provider reports use the [service identity](src/lib/network/service_identity.ts). Private case-update addresses stay separate from the case and provider correspondence.

## Campaigns and criminal referrals

Campaigns group confirmed sites by shared observations. The [eight indicator types](src/lib/campaign/schema.ts) cover servers or service accounts, payment accounts, command templates, kit files or page structures, tracking pixels, advertising accounts, registered domains and server IPs. Server IPs are infrastructure context only. A shared file can be copied, and two sites can be connected indirectly through a third. The public record and filings distinguish these leads from established facts about control.

The public page at `/campaigns/<id>` counts a site once and links its observations to the cases that supplied them. The Technical tab explains direct matches, single-site findings and context. Operators can rebuild grouping from `/operator/campaigns`. To inspect a proposed regrouping offline, see the [campaign rebuild dry run](scripts/campaign_rebuild_dry_run.ts).

### Trace a finding to its evidence

Download `/campaigns/<id>/evidence.zip`. Start in `indicators.csv` and match the observation keys to `observations.csv`. Each key identifies a case and its site report. The index distinguishes when the case opened, when the indicator was recorded and when each file was captured. The listed paths and SHA-256 digests distinguish captures that used the same filename. A site with several observations still has one row in `sites.csv`.

The archive includes `dossier.txt`, `dossier.json`, site analyses, retained files and provider correspondence. A visit can include `visit-record.json`, a readable `visit-protocol.txt`, a hash manifest and an RFC 3161 timestamp. Check `missing-files.txt` when present for unavailable files or checksum mismatches.

### Review a filing

Open `/operator/campaigns/<id>` and choose an authority. Email, Mein Justizpostfach (MJP) and manually recorded submissions share a filing history. A supplement requires an earlier complaint and at least one new site. Resolve any pending filing first. Once an authority assigns a case reference, the operator can prepare preservation notices for providers.

Review the recipient, subject, sites and evidence before approval. Saving, approving or discarding a mail checks its revision. If another tab changed it, compare both versions and review again.

Unapproved MJP previews expire after seven days. Approved filings retain the reviewed PDFs and a manifest binding their hashes to the recipient, subject, case reference and site selection. Queued delivery uses those stored bytes. A new site belongs in a later supplement. A withdrawn or reassigned site can require a new review. When delivery is uncertain, reconcile the stored message ID against the outbox before proceeding.

Configure the operator and complainant for referrals. See the [referral design](docs/design/criminal-referral.md) for background.

```text
OPERATOR_PASSWORD=<at least 16 characters>
REFERRAL_COMPLAINANT_NAME=<full name of the complainant>
REFERRAL_COMPLAINANT_ADDRESS=<street; postcode city>
REFERRAL_COMPLAINANT_PHONE=<optional>
```

## Mail configuration

Provider reports and case updates have separate recipients. The optional update worker requires a configured SMTP transport, a valid `SMTP_FROM` and an HTTPS `NEXT_PUBLIC_SITE_URL` (HTTP is accepted on loopback). `SMTP_RETURN_PATH` defaults to the sender. A temporary SMTP rejection can be retried after five and thirty minutes. An ambiguous send is never retried automatically.

Reports leave through our own relay, Postfix with DKIM on respond5 ([docker/mailer](docker/mailer/docker-compose.yml)); one mailbox receives everything:

```text
SMTP_HOST=phishing-mailer SMTP_PORT=587 SMTP_SECURE=false  # the relay on dokploy-network
SMTP_USER=reports@phishing.support SMTP_PASS=<MAILER_SASL_USERS password>
SMTP_FROM=support@phishing.support      # visible sender of every report
SMTP_RETURN_PATH=bounces@mail.phishing.support  # envelope sender: the relay files bounces itself
RELAY_BOUNCE_MAILDIR=/app/data/relay-bounces    # where the relay files them, read by the app
IMAP_HOST, IMAP_PORT, IMAP_SECURE, IMAP_USER, IMAP_PASS
IMAP_MAILBOXES=phishing.report,phishing.support  # every folder that receives intake mail or provider replies
IMAP_SHARED_MAILBOXES=INBOX,Junk        # folders shared with personal mail (e.g. Inbox and Spam/Junk); only mail addressed to REPLY_DOMAIN or a configured provider reporter alias is read
IMAP_LISTEN_ADDRESS=report@phishing.support
REPLY_DOMAIN=phishing.support           # must equal the IMAP_LISTEN_ADDRESS domain
GNAME_REPORTER_EMAIL=<optional>         # an @icloud.com alias of the IMAP account: GNAME mails its form's code only to mainstream providers
```

Each abuse email uses `SMTP_FROM` as its visible sender and a new opaque `Reply-To` such as `abuse-<48 hex>@phishing.support`, unique to one route. Bounces go to the envelope sender `SMTP_RETURN_PATH`, which the relay keeps: it files them into `RELAY_BOUNCE_MAILDIR` on the shared data volume, and the app ingests them like IMAP mail (`src/lib/imap/maildir.ts`). They cannot go to the iCloud mailbox, which refuses every bounce notice from our relay (`554 5.7.1 [HM08]`). A server that refuses the attached phishing mail rather than the mailbox gets the report once more with the mail attached as text; servers known to do so get text from the start (`src/lib/abuse/mail/attachment_policy.ts`). iCloud's own SMTP refused reports carrying live phishing URLs (`550 5.7.1 [CS101]`), which is why reports do not go out through the mailbox provider. A refusal by the relay itself is detected (`src/lib/abuse/mail/relay_refusal.ts`) and retried once per relay: changing `SMTP_HOST` resends every report the old relay refused last. `REPLY_DOMAIN` must deliver into one of `IMAP_MAILBOXES` (for iCloud Custom Email Domain, enable **Allow All Incoming Emails**; see Apple's [catch-all guide](https://support.apple.com/guide/icloud/allow-all-incoming-emails-mm9e3ee0680f/icloud)). Do not substitute plus-addressing.

Every abuse email subject carries a case tag such as `[PS-50a7a280104d]`, because most helpdesks answer from their own address without `In-Reply-To`. The mailbox listener watches every folder and routes each message exactly once, strongest evidence first:

1. A delivery report (an RFC 3464 notification or an MTA's plain-text bounce, `src/lib/abuse/mail/delivery_report.ts`) is stored as a bounce on the route whose outbound `Message-ID` it returns or threads to; Exchange threads its non-delivery reports like replies. A permanent failure marks the email undeliverable and moves the report on to the target's next published abuse contact; a temporary one resends it with the same identity, 15 minutes after the first send and doubling each time, until the route's sixth send or three days after its first (`deliveryRetryDelayMs` in `src/lib/abuse/worker/retry.ts`). After that it counts as permanent (`delivery_retries_exhausted`). A notice about a send that already failed changes nothing. The reply classifier never decides a bounce: to a model, a no-reply autoresponder reads like one.
2. A message addressed to one of our generated `Reply-To` identities, or whose `In-Reply-To`/`References` names one of our outbound `Message-ID`s, is stored on that route.
3. An authenticated notification from a direct provider (Netcraft) is stored on the route whose receipt ID it names. Cloudflare's correspondence is read from its submitted-report API instead (hourly for 30 days after submission), so its emails are not attached twice.
4. A reply whose sender iCloud authenticated (DMARC, or an aligned DKIM/SPF pass) and which we emailed is stored on that sender's route when it names the case tag or case URL, or else repeats our exact subject.
5. Otherwise, mail to `IMAP_LISTEN_ADDRESS` becomes an email submission (already-read intake mail is skipped).
6. Everything else is recorded as ignored in the `mail_ingest` ledger and left in the mailbox.

A message that fits more than one route attaches to none. An unauthenticated sender never selects a report.

### Provider-facing reports

Provider-facing reports are not copies of the AI analysis shown in the
submission's Analysis tab. The detailed analysis is retained as audit evidence,
while every direct provider adapter builds its own bounded report from the
normalized target, observed URL(s), allegation category, and detected evidence
indicators. Cloudflare receives a hosted-content/abuse-policy narrative, Netcraft receives a concise
infrastructure-investigation reason, and Tencent receives a domain-abuse
narrative that fits its short form field. A provider-specific draft is pinned
before its external request and is what the provider receives.

The submission detail page distinguishes a verified/queued route, local draft
preparation, an in-flight provider request, a provider-confirmed submission,
and an ambiguous external outcome. “Provider receipt has not been confirmed
yet” means the last of those lifecycle boundaries has not produced a verified
provider response; it is not by itself a delivery failure. A slow provider
preflight (for example, CAPTCHA solving) runs in its own worker slot and does
not hold unrelated provider routes behind it.

### Outbound client identity

Every server-side request to a third party goes through `fetchAs(userAgent,
fetch?)` (`src/lib/http/fetch.ts`), which sets one User-Agent from
`src/lib/network/service_identity.ts`; Bun's default `Bun/…` is never sent,
because a gateway can deny it before any handler runs (AWS did).

- `browserUserAgent` (desktop Chrome) for endpoints a provider's web page
  calls: the AWS, MSRC and DigitalOcean forms, the Tucows and NameSilo form
  sessions, the Alibaba Cloud and Cloudflare dashboard APIs, Eranet's and
  GoDaddy's portal lookups, and links a provider mails.
- `serviceUserAgent` (`PhishingSupport/1 (+https://phishing.support)`) for
  APIs meant for programs: Netcraft, GoDaddy's keyed API, RDAP and the IANA
  bootstrap, RIPEstat, Globalping, urlscan, Tranco, jsDelivr, country.is,
  Telegram, VirusTotal, MalwareBazaar and the time-stamping authorities
  (every `bounded_fetch` client sends it). The XARF report part names it too.
- `discordUserAgent` for Discord's API, which requires
  `DiscordBot ($url, $versionNumber)`.

Requests to a reported site are a different matter: they present the
visitor's or a browser's headers on purpose (`browserRequestHeaders`).

### Provider-facing email drafts

An abuse-mailbox route does **not** send the stored AI analysis as the
message body. Before SMTP, the abuse worker creates a separate provider-facing
draft for each resolved recipient. The draft has a recipient-specific greeting
(for example, the Hostinger organization from RDAP), the exact normalized target
and observed URLs, a bounded evidence summary, the available evidence filenames,
and an explicit request to investigate and mitigate. When configured, a separate
OpenAI Responses call writes only the short evidence summary; the surrounding
email remains a code-owned template. If the model is unavailable, the worker
sends a factual deterministic summary rather than failing or copying the
analysis. Model output is schema-validated, bounded, checked for long verbatim
passages and unapproved URLs, and treated as untrusted data.

The first draft is persisted in the provider run before SMTP and is reused
unchanged only for a retry that is durably known to have failed before provider
acceptance. A draft that is not a verified, persisted report is stopped rather than resent. Drafting and reply
classification use the analysis endpoint (`OPENAI_API_KEY`,
`OPENAI_API_BASE_URL`, `OPENAI_MODEL`); each call is bounded to 45 seconds. The deterministic template works
without an AI configuration.

## Analysis stream recovery

Model analysis requests are streamed through `OPENAI_API_BASE_URL`. A provider can
accept the HTTP request with `200 OK` and still send a `server_error`, timeout, or
connection failure later in the SSE stream. The analyzer treats the complete stream
(not just `responses.create`) as the retry boundary: transient failures are retried
with bounded exponential backoff (up to three complete attempts by default), but a
partial model answer is never replayed into the same run. Permanent, authentication,
and schema failures remain failed immediately, with the last error and attempt count
stored in the analysis-run diagnostics.

Set `OPENAI_ANALYSIS_MAX_ATTEMPTS` to tune the attempt limit. Model cooldowns are recorded on queued work. The case page can retry eligible failed or unreported analyses that have yet to create a report. Email retries reuse the stored source. Website retries can reuse an archive or request a fresh visit when new instructions are supplied. Concurrent requests share the same claim.

## Netcraft reporting

Every report target with one or more validated observed URLs gets an independent Netcraft Reporting API v3 URL submission, alongside the resolver-selected routes. Google Safe Browsing is not reported to: its consumer form refused most automated reports and its Submission API is open only to allowlisted customers. Every confirmed phishing email is filed with Netcraft's `POST /report/mail` endpoint using the recipient-redacted RFC 822 source stored as report evidence. Netcraft rejects a message without a parseable sender, so a message with no `From` address (for example a forwarded bounce) is submitted with an explicit `From: Unknown sender <unknown-sender@invalid>` header. Messages over Netcraft's 20 MiB limit are settled as insufficient evidence and never sent. Each returned submission UUID is kept on the route.

Netcraft's API requires a reporter email. The service sends its own mailbox and never discloses a submitter's address. URL-only providers are never given invented URLs.

## Sharing feeds

Confirmed detections also go to systems defenders and law enforcement already read, whatever the jurisdiction (design: `docs/design/sharing-feeds.md`):

- **Spamhaus Threat Intel Community** (`SPAMHAUS_SUBMISSION_API_KEY`): an automatic, supplemental submission for every domain or IP target with an observed URL and for every phishing email. An attacker-registered domain goes as a domain submission. Platform tenants (`*.onrender.com`, `*.trycloudflare.com`), popular sites and IPs go as URL submissions. Phishing and impersonation go as `phish`, fraud as `scam`. The submission list is read back, so a DBL listing shows as "Listed by Spamhaus" and the site as blocklisted.
- **APWG** (`APWG_REPORT_MAIL_ENABLED`): every confirmed phishing email is forwarded, recipient-redacted and as an attachment, to `reportphishing@apwg.org`, which feeds the APWG eCrime eXchange. This is a machine intake, so these mails go out without per-mail approval.
- **Public pull feed** (`PUBLIC_FEEDS_ENABLED`): `/feeds/misp/manifest.json` is a MISP feed with one TLP:CLEAR event per campaign, and `/feeds/phishing.csv` lists every confirmed site with its state. Both carry what the public campaign pages show, never bot or webhook tokens, chat IDs or IBANs.

## Privacy note

Only submit emails or links that you are allowed to share publicly. The project is intended to help protect users and organizations - do not use it to probe private systems or to impersonate abuse inquiries.

## Contributing

Run the following checks in a clean checkout with Bun 1.4.2 and `bsdtar` available. On Linux the archive reader is provided by `libarchive-tools`. Browser tests use the Chromium build selected by the installed Patchright version. On Linux, add `--with-deps` to the browser install command if system dependencies are missing.

```sh
bun install --frozen-lockfile
(cd tools/cloudflare-origin-probe && bun install --frozen-lockfile)
bunx --no-install patchright install chromium
bun --no-env-file run typegen
bun --no-env-file run typecheck
bun --no-env-file run typecheck:test
bun --no-env-file run test --timeout 30000 ./src ./tools/cloudflare-origin-probe
bun --no-env-file run build
```

Set `PHISHING_TEST_CHROMIUM` to an executable path to override browser discovery. Some browser fixtures can skip locally when the browser is missing. The [release workflow](.github/workflows/verify.yml) requires the browser, limits test networking to loopback, builds the production Docker image and applies migrations twice to a fresh database. It runs on pull requests and pushes to `main`.

For changes to classification or ownership review, run `bun --no-env-file scripts/evaluate_decisions.ts` to replay the synthetic controls offline. The [decision evaluation guide](docs/design/decision-evaluation.md) describes how to compare recorded answers on disjoint campaigns, include withdrawn and unreported cases, and interpret wrong targets, misses and review workload. These fixtures do not estimate production accuracy.

Keep changes focused. Start with a failing test that exercises the user-visible behavior and use disposable fixtures. Never send live provider reports from tests.
