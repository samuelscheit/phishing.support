# Design: sharing detections with CERT-Bund, APWG eCX and other feeds

Status: the "now" items are implemented and deployed, 2026-12-06.

| Channel | Code | Switch | Production |
|---|---|---|---|
| Spamhaus Threat Intel Community | `abuse/providers/spamhaus` | `SPAMHAUS_SUBMISSION_API_KEY` | off: no key yet |
| APWG `reportphishing@apwg.org` | `abuse/providers/apwg_report_mail` | `APWG_REPORT_MAIL_ENABLED` | on |
| Public MISP/CSV feed | `campaign/misp.ts`, `campaign/feed.ts`, `/feeds/*` | `PUBLIC_FEEDS_ENABLED` | on |
| CERT-Bund campaign mail | `sharing/certbund*.ts`, on `campaign/mail.ts` with the brand mails | `CERT_BUND_SHARING_ENABLED` (automatic drafting; the button works without it) | button only |

Where the code differs from the plan below:

- APWG is a supplemental provider that sends through the normal abuse-mail path; the contract has no `fixedMailbox`.
- Public pages and feeds show URLs through `network/public_url.ts`: query values redacted, and segments naming an e-mail address or a canary replaced. Spamhaus gets scheme, host and path only. Providers and authorities still get the exact URL.
- `isPlatformHost`/`hostRegistration` (`network/registered_domain.ts`) decide for every caller whether a host is a platform tenant. A canceled report is no campaign member (campaign rules v11).
- `markInactive`/`withdraw` (eCX) are not built; eCX stays "later".

The operator's decisions on the open questions:

1. Machine-intake mailboxes (APWG, later OpenPhish) are mailed automatically, without per-mail approval.
2. CERT-Bund: no human first contact. The drafts are in English and are approved per mail.
3. APWG eCX: no application for now.
4. The public MISP/CSV feed: build it.
5. CFLW: a first-contact draft is in [docs/outreach/cflw-first-contact.md](../outreach/cflw-first-contact.md). It is not sent until the operator approves it.
6. Google Safe Browsing stays disabled. The README and the privacy page no longer list it.
7. Spamhaus: no key is set in production yet; the provider stays unavailable until `SPAMHAUS_SUBMISSION_API_KEY` is set.
8. CERT-Bund receives the attacker-published tokens, in a section marked TLP:AMBER.

Plan as written before these decisions: Research basis: [criminal-referral-routes.md](../research/criminal-referral-routes.md), [escalation-recipients.md](../research/escalation-recipients.md), and the primary sources cited below. Facts marked **(unverified)** come from secondary sources or inference only.

## Why

The Zentralstelle Cybercrime Bayern declined complaints without a Bavarian victim, but welcomed takedowns. What we detect should therefore reach the systems defenders and law enforcement already read, whatever the jurisdiction. Those systems are browser blocklists, mail filters, industry exchanges and CERTs. Our detections matter most where Certificate-Transparency detectors are blind. That covers platform tenants on `*.onrender.com`, `*.vercel.app`, `*.netlify.app` and `*.workers.dev`, which share wildcard certificates, so BigPhish never sees them ([COSSAS/bigphish](https://github.com/COSSAS/bigphish): it reads domains from CT logs and ignores paths).

## Overlap with brand-owner-reporting.md

[brand-owner-reporting.md](brand-owner-reporting.md) is being written in parallel. This plan depends on it in three ways:

- **It removes the authority part of the criminal referral.** That covers `referral/authorities.ts`, `routes.ts`, `service.ts` and the `case_reference` column. It also generalises the campaign report into one carrying `brand:<id>` mail routes, deduplicated by **member key** across all campaign reports. The CERT-Bund mail here is the same kind of route (`share:certbund`). **One generic campaign-mail service must serve both;** see section 4. Whichever doc lands second builds on the other's service and does not add its own.
- **It plans the Microsoft report-unsafe-site form** (which feeds SmartScreen) and APWG eCX as "phase 3". In this plan both are feed channels for every site, not brand channels. The brand doc should drop them, and this doc owns them.
- **Its open question 5 (strip tokens and IBANs from the public archive)** decides the TLP of what we share here (section 5). The answer must be the same in both docs.

## 0. What is wired up today

| Channel | State | Where |
|---|---|---|
| Netcraft URL API | automatic, supplemental for every domain/IP target with an observed URL | `abuse/providers/netcraft` |
| Netcraft mail API | automatic, for every phishing e-mail (recipient-redacted .eml) | `abuse/providers/netcraft_mail` |
| URLhaus | automatic submission of malware download URLs (`threat: malware_download`) during the investigation | `exfiltration/downloads/urlhaus.ts`, `investigation/run.ts` |
| VirusTotal, MalwareBazaar | lookups and sample uploads for the malware gate | `abuse/approval/malware_proof.ts`, `exfiltration/downloads/*` |
| Telegram, Discord | platform reports and webhook deletion | `abuse/providers/discord_*`, exfiltration reporting |
| CERT-Bund | **only** as a per-site escalation mail for sites **hosted in Germany** whose providers did not act, drafted and approved | `abuse/escalation/recipients.ts` (`NATIONAL_CERTS.DE`), `notice.ts` `certDraft` |
| Google Safe Browsing | **removed** in `99e402bf`: the reCAPTCHA form was rejected 12 of 15 times. `provider_stats/organisation.ts` and README still mention it | — |
| APWG, OpenPhish, Spamhaus, PhishTank, ThreatFox, SmartScreen, eCX | not wired. The APWG and SmartScreen links appear on the public help pages only | — |

## 1. Research per target

| Target | Intake | Eligibility and cost | Format and limits | Who consumes it | Receipt and tracking |
|---|---|---|---|---|---|
| **CERT-Bund (BSI)** | `certbund@bsi.bund.de`, PGP or S/MIME optional ([contact](https://www.bsi.bund.de/EN/Themen/Unternehmen-und-Organisationen/Cyber-Sicherheitslage/Reaktion/CERT-Bund/Kontakt/kontakt.html)). Incidents also via the MIP report form ([incident reports](https://www.bsi.bund.de/EN/Themen/Unternehmen-und-Organisationen/Cyber-Sicherheitslage/Reaktion/CERT-Bund/Meldungen-Vorfaelle/meldungen-vorfaelle_node.html)). No published phishing-site intake or format. `phishing@bsi.bund.de` appears only in blogs **(unverified)**. | free, anyone | free-form mail. No published format, TLP rule or limit. | Its own situation picture ("a basis for initiating measures or issuing warnings"). CERT-Bund-Reports go automatically to **German** network operators by IP, fed by partners such as Shadowserver, Team Cymru and Spamhaus, and cover malware, vulnerable and open services; phishing is not listed ([CERT-Bund-Reports](https://www.bsi.bund.de/EN/Themen/Unternehmen-und-Organisationen/Cyber-Sicherheitslage/Reaktion/CERT-Bund/CERT-Bund-Reports/cert-bund-reports_node.html)). Forwarding to foreign CERTs via FIRST or TF-CSIRT is plausible **(unverified)**. | Ticket numbers by reply **(unverified)**. |
| **APWG eCX** | REST API: `https://ecrimex.net/api/v1`, sandbox `https://sandbox.ecx2.ecrimex.net/api/v1`, `Authorization: Bearer <key>` ([OpenAPI spec](https://github.com/APWG/ecx2-openapi-doc), `ecx2-openapi.yaml` v1.1.2) | **Members only.** Open to organisations: FIs, ISPs, vendors, LE, government, university researchers, NGOs. The application must come from the organisation's own mail domain; Gmail, Proton and GMX are refused. Dues: Accredited Reporter **$1,500**, Individual Corporate $2,500, Corporate $5,000, up to $15,000. A DSA and an invoice come after approval. "Sometimes" discounts for non-profits and NGOs ([membership](https://apwg.org/membership)). The Researcher Data Grant is for research centres, universities and NGOs. It grants **read** access, and asks "whether new data will be shared back" ([grant](https://antiphishing.org/cybercrime-researcher)). Individuals are not listed. Whether Accredited Reporter may POST to `/phish`, `/malicious-domain` and `/cryptocurrency-addresses`, given that the membership table lists the "Phish Data Module" only from Sponsoring up, is **unclear**. | `POST /phish` `{url*, confidence* ∈ {0,50,90,100}, brand, disc (epoch), status active/inactive, ip[], asn[]}`. `PUT /phish/{id}` updates confidence or status. `POST /malicious-domain` `{domain*, confidence*, brand, ip[], status, …}` plus `/notes`. `POST /cryptocurrency-addresses` `{currency*, address*, discoveredAt*, confidence*, crimeCategory, siteLink, source, …}`. Errors: 409 duplicate, 428 for confidence 0 on submit, 429 rate limit ("exponential backoff"). No numeric limit is published. | Members: "browser developers and security vendors who use the data to block phishing"; registrars and registries for suspensions; "responder / investigator organizations" ([eCX](https://apwg.org/ecx)). LE are members of APWG. | Each record has an `id`, and submitters can view their own submissions. Every record is traceable to the DSA signer. |
| **reportphishing@apwg.org** | mail: forward the phishing **e-mail**, "Forward As Attachment" preferred. Website URLs go through a web form at `apwg.org/submissions/report-phishing` ([page](https://apwg.org/reportphishing/)) | free, anyone | .eml attachment | "can be processed by APWG members and re-lodged on the APWG's eCrime eXchange as a high-confidence data record". The eCX spec has a read-only `report-phishing` module, which is probably this intake **(inference)**. | No acknowledgement is mentioned. |
| **OpenPhish** | `report@openphish.com`, "new, live URLs" only ([KB](https://openphish.com/kb.html)) | free | URLs in mail | A commercial feed and a free community feed ([public_feed](https://github.com/openphish/public_feed)). The premium feed is free for LE ([feeds](https://openphish.com/phishing_feeds.html)). | None. A URL is not re-reported within 14 days. |
| **Spamhaus Threat Intel Community** | API `https://submit.spamhaus.org/portal/api/v1/` with `submissions/add/{ip,domain,url,email}` ([API](https://submit.spamhaus.org/api/)) | free account, verified e-mail, API key shown once | `{threat_type, reason ≤3999, source.object}`. The threat types come from `lookup/threats-types`. "phishing" is a form option, but its code is **(unverified)**. Rate limiting exists, but no figures are published. | DBL/SBL/XBL users: mail filters, resolvers, CERT-Bund itself (above). Spamhaus answers LE requests ([history](https://www.spamhaus.org/history/)). | `id` per submission; `208` "already reported". `GET submissions/list` returns `listed` (the dataset names once listed) and `last_check`, for the **last 30 days only**. |
| **Google Safe Browsing** | consumer form (removed here, see above). The Web Risk **Submission API** is gated: "Contact sales"; only allowlisted Brand Phishing Protection customers ([docs](https://docs.cloud.google.com/web-risk/docs/brand-phishing-protection)). Quota 1,000/day ([quotas](https://docs.cloud.google.com/web-risk/quotas)). | not available to us | — | Chrome, Firefox, Safari | Operation status per submission (API only) |
| **Microsoft SmartScreen** | web form `feedback.smartscreen.microsoft.com` / WDSI report-unsafe-site. The Graph `urlThreatSubmission` (beta) is for Defender for Office 365 tenants and needs app permissions; its effect on SmartScreen is **undocumented** ([Graph](https://learn.microsoft.com/en-us/graph/api/resources/security-urlthreatsubmission?view=graph-rest-beta)) | free (form) | form, up to 100 URLs per submission (brand doc, reported) | Edge, Windows | none |
| **PhishTank** | closed to new users since about 2020 ([register](https://www.phishtank.com/register.php)) | — | — | — | — |
| **abuse.ch ThreatFox** | API with an `Auth-Key` ([API](https://threatfox.abuse.ch/api/)) | free key | IOCs with `threat_type`/`ioc_type`/`malware` (Malpedia) | SOCs, CERTs | ID per IOC. **"Do not share any IOCs related to spam, phishing or other threats"**; malware only; IOCs no older than 10 days ([FAQ](https://threatfox.abuse.ch/faq/)). |
| **CFLW / BigPhish** | none public. BigPhish is open source (COSSAS, TNO, used by Dutch police); CFLW sells monitoring ([CFLW](https://cflw.com/services/web-abuse-monitor)). No data intake or feed product found. | — | — | — | — |
| **Chainabuse** (wallets) | API. A free key allows 10 calls a month of 50 reports each; batch POST is described as a partner feature **(unverified for free keys)** ([limits](https://docs.chainabuse.com/docs/getting-started-2-1)) | free / partner | JSON, with an LE-contact opt-in | LE partners get private data | report ID |
| **BSI Phishing-Radar** (Verbraucherzentrale NRW) | forward phishing **mails** to `phishing@verbraucherzentrale.nrw` ([VZ NRW](https://www.verbraucherzentrale.nrw/wissen/digitale-welt/phishingradar/betrug-phishingmails-und-falsche-sms-von-ministerien-und-behoerden-76907), [BSI](https://www.bsi.bund.de/DE/Service-Navi/Abonnements/Newsletter/Buerger-CERT-Abos/Newsletter-Einfach-Cybersicher/Einfach_Cybersicher_261104/_documents/Basics_2_Phishing-Radar.html)) | free | forwarded mail | BSI situation picture, consumer warnings | none |
| **urlscan.io public scans** | API, public visibility | free tier, quotas vary **(unverified)** | URL | urlscan Pro's phishing feed is built from public scans ([pricing](https://urlscan.io/pricing/urlscanpro/)) | scan UUID |

## 2. Now, later, not

**Now (no membership needed):**

1. **Spamhaus**, per site, through the API, automatic. It is free, it is a real API with IDs and a `listed` status we can show, and it reaches mail filters and resolvers. Through CERT-Bund-Reports it even reaches German network operators.
2. **CERT-Bund**, per campaign, by mail, drafted and approved. It is the national CERT that invited takedowns. Its intake for third-party phishing is undocumented, so the first mail is a human first contact that asks for format, scope and TLP (open question 2).
3. **reportphishing@apwg.org**, per phishing **e-mail**: the recipient-redacted .eml we already give Netcraft, as an attachment. It is free and lands in eCX without membership.
4. **A public pull feed** of our confirmed detections (MISP feed plus CSV, TLP:CLEAR, no tokens). A pull feed needs nobody's permission: CERT-Bund, CERTs with MISP, CFLW, OpenPhish and researchers can subscribe. It also closes the CT-detector gap for platform tenants in one place, and every first-contact mail can point to it. This is not in the brief, so see open question 4.

**Later:**

- **APWG eCX:** the highest value once access exists (browsers, registrars, LE). It waits on membership: a human application, cost, and the legal entity question. The design is in section 3.3, so the client is a small step once a key exists. Build and test it against the sandbox only after a key is granted.
- **OpenPhish `report@`:** a daily digest mail of new live URLs. It is cheap and reaches its feed customers, but has no receipt, and Netcraft already covers that audience largely **(unverified)**. Add it once the generic fixed-mailbox feed route from step 3 exists.
- **Microsoft SmartScreen form**, filed by the generic portal agent (`abuse/portal`) in batches of up to 100 URLs. It has no receipt. Coordinate with the brand doc so Microsoft-brand sites are not filed twice.
- **Chainabuse** for wallet payment receivers, once partner batch access is confirmed.
- **Phishing-Radar** for German-language phishing mails, the e-mail sibling of item 3.
- **urlscan public scans:** a cheap way into urlscan Pro's feed. It only becomes useful if a consumer confirms it uses them.

**Not:**

- **PhishTank:** registration closed.
- **Google Safe Browsing:** the form failed in production, and the Submission API is for allowlisted paying customers. Revisit only if Google grants access (open question 6).
- **ThreatFox:** phishing is explicitly excluded, including the Telegram bots of phishing kits. Malware download URLs already go to URLhaus. The only fit would be malware C2 servers, which our visits never observe.
- **CFLW/BigPhish as an intake:** none exists. Instead, offer them the pull feed in a first contact (open question 5).

**Automatic or approved.** The rule "every outbound mail to an authority or provider is drafted and individually approved" applies to CERT-Bund. Automatic submission is proposed for:

- **Spamhaus, eCX and other API feeds.** They are machine intakes with no person addressed. They receive the same facts Netcraft already receives automatically and the public campaign page already shows. They are bounded by the provider definition's pinned payload, and reversible in eCX (`PUT` confidence 0 or status inactive).
- **`reportphishing@apwg.org` and `report@openphish.com`.** These are machine-processed intake mailboxes too, not a provider's abuse desk or an authority. Strictly, though, they are mail, so open question 1 asks the user. The default until answered is approval.

## 3. Integration design

### 3.1 Three shapes, all on existing machinery

| Shape | Unit | Trigger | Built on |
|---|---|---|---|
| **A. Per-site feed provider** (Spamhaus URL/domain, eCX `/phish`, APWG mail) | one route per report target | resolution, like Netcraft (`supplemental: true`) | `ProviderSubmissionProvider`, registry, executor, receipts, duplicate handling |
| **B. Per-campaign route** (CERT-Bund mail, eCX `/cryptocurrency-addresses` and `/malicious-domain`) | one route per campaign and recipient, then supplements with what that recipient has not got | after `link_campaign`, in the job that drafts brand mails | the generic campaign-mail service of the brand doc (section 4) |
| **C. Pull feed** | none: rendered from stored data | request | `campaign/dossier` (moved by the brand doc), `public_view` |

Campaign-level indicators exist only after linking, which runs after resolution. That is why wallets and attacker-registered domains go through shape B, not A. Shape A cannot see them when its routes are created.

### 3.2 Spamhaus (shape A)

- **Definition:** `providers/spamhaus/definition.ts` with key `spamhaus`, role `blocklist` and `supplementalTargets`:
  - `domain` and `ip` targets with an observed URL;
  - `email` targets.
  
  It pins the API base, the threat-type code read once from `lookup/threats-types` (pinned, with a test that fails if the pin and the docs diverge), and `maximumReasonLength: 3999`.
- **Payload** (`payload.ts`):
  - A **URL** submission for every observed URL. A target with several URLs gets one route whose run sends the first URL. Spamhaus has no batch endpoint, and one run must be one irreversible call. The remaining URLs stay in Netcraft's batch and on the feed.
  - Where the host is **attacker-registered**, a **domain** submission instead: `registered_domain` is not a platform's and not popular (`isPlatformHost`, `popular_domains`). A domain listing in DBL is stronger than a URL one.
  - Platform tenants (`*.onrender.com`) always go as URLs. Submitting the platform's domain would be wrong.
  - An `email` target sends the redacted raw source if it is ≤150 KB; otherwise it settles `insufficient_evidence`.
  - `reason` is built from the existing provider-facing evidence (`kit/report_payload`): what the page asks for, where the data goes, and the case URL.
- **Response handling:**
  - `200` with `id` becomes the receipt.
  - `208` becomes `ProviderSubmissionDuplicateError`, which adopts an earlier receipt; otherwise it settles as submitted with the text "already reported".
  - `401` becomes `ProviderSubmissionNeedsHumanError` (key revoked).
  - `429` becomes `ProviderSubmissionRetryLaterError` with Retry-After.
  - `400` becomes `ProviderSubmissionRejectedError`.
  - Transport errors after the marker are ambiguous. `findSubmission` then searches `submissions/list` for the same `source.object` since `sentAt`.
- **Tracking:**
  - `fetchCorrespondence` reads `submissions/list` (paginated, filtered to the receipt `id`) for the 30 days the API keeps it.
  - A `listed: ["DBL"]` result becomes `decisionOf` → `action_taken`, "Listed by Spamhaus (DBL)". The public site state becomes `blocklisted` through the existing `siteTakedown`.
  - When `last_check` is set and nothing is listed, the result is `no_threat`. `final` comes after 30 days or when listed.
- **Mail risk:** a DBL listing makes later mails that name the domain bounce (`mail/content_refusal.ts`). `malware/defang.ts` already defangs for this reason. Before enabling, verify that every outbound template defangs reported hosts. Escalation, retraction and brand mails are the ones most at risk.
- **Retraction:** Spamhaus has no withdraw endpoint **(unverified)**. The retraction flow shows a manual step: "ask Spamhaus to delist". It already has manual steps (`ESCALATION_STEP_RESOLVED_EVENT`).

### 3.3 APWG eCX (shape A and B, once a key exists)

- **`ecx_phish` (shape A, per site):** a supplemental provider for `domain` and `ip` targets with an observed URL.

  | eCX field | From |
  |---|---|
  | `url` | the reported observed URL. For path tenants (`siteGroupOf`) the full URL with its path, never the platform root. |
  | `brand` | the site's `verdict.impersonates.name`, only when its `officialUrl` passes the brand guard the brand doc extracts (`brandDomainOf`). Otherwise omitted. |
  | `disc` | the epoch of the capture that confirmed it |
  | `status` | `active` (the route exists only for a confirmed live site) |
  | `confidence` | **100** when the visit proved exfiltration: an `operator_server` indicator with role `receives_data` that received the synthetic values. Otherwise **90** ("AI script found this"), which is honest for an LLM verdict without a visit proof. |
  | `ip`, `asn` | the target's hosting from `resolverSnapshot` / `liveness/hosting`, unless a CDN fronts it |

  `409` becomes `ProviderSubmissionDuplicateError`, which adopts the existing record via `POST /phish/search` by URL. We need its `id` for updates. The receipt is the eCX `id`.
- **Lifecycle updates:** these are the reason to keep the receipt.
  - When the liveness check confirms the site down (`TAKEN_DOWN_STATES`), `PUT /phish/{id} {status: "inactive"}`.
  - When a site is retracted, `PUT {confidence: 0}`.
  - This needs two optional members on the provider contract, called by generic code for routes with a receipt: `markInactive?(confirmationId)` from the liveness worker and `withdraw?(confirmationId)` from `retraction/retract.ts`. No provider names appear in generic code.
- **Campaign records (shape B, automatic):**
  - Crypto `payment_receiver` indicators go to `/cryptocurrency-addresses`, with `currency` from the indicator's chain, `crimeCategory` = the campaign kind, `siteLink` = the first site, and `source: "web"`.
  - Attacker-registered `registered_domain` values go to `/malicious-domain`. Its `/notes` gets the campaign link, the public campaign URL, the kit hashes and the exfiltration backend IDs (bot ID, webhook ID). The `/phish` body has no notes field, so this is the only place eCX can carry the campaign grouping.
  - IBANs have no eCX module and are not sent.
- **Access is not built speculatively.** The definition and payload builder can be written with the sandbox spec. The submitter lands only with a key, behind `available()` = key configured.

### 3.4 reportphishing@apwg.org (shape A, mail)

A supplemental definition for `email` targets with a **fixed mailbox**. The route is an `email` route with `verifiedEmail` = the mailbox from the definition. It carries the stored recipient-redacted .eml as an `message/rfc822` attachment, with a one-line body. It reuses the outbound mail path and the redaction `netcraft_mail` already relies on.

- **New in the contract:** `fixedMailbox?: { address, format: "forward_attachment" | "url_digest" }` on `ProviderSubmissionDefinition`. The resolver then emits an `email` route instead of a `provider_submission` route. OpenPhish's daily digest (later) is the second user of the field.
- **Approval:** open question 1. If approval is required, the route starts in `awaiting_approval` through `draftMailRoute`.

### 3.5 CERT-Bund (shape B, mail, approved)

- **Recipient:** a `share:certbund` route on the campaign report. It reuses the brand doc's generic campaign-mail service (section 4), with its own draft builder `sharing/drafts.ts` (English, or German on request; open question 2).
- **When drafted:** automatically, only for campaigns that meet a threshold, to keep the approval queue small:
  - at least 3 sites; or
  - an exfiltration backend; or
  - German relevance: page language `de`, a German brand, or hosting in Germany.

  Other campaigns get a button. Supplements carry only members no live `share:certbund` route has carried, across merges (the brand doc's member-key rule), at most weekly.
- **Content:**
  - a TLP 2.0 marking in the subject and per section;
  - the summary, linking indicators and site table from `describeIndicatorEnglish` / `archive_text`;
  - `sites.csv` and `indicators.csv` (`dossierAttachments`);
  - the MISP event JSON of the campaign, the same document the pull feed serves;
  - links to the public campaign page and `evidence.zip`;
  - the fixed sentence that harvested tokens were not used.
- **Overlap with the escalation ladder:** the per-site `certDraft` to CERT-Bund for German-hosted sites stays. It is a different message, "a German host does not act", and needs no campaign. When the campaign mail already listed the site, the escalation mail cites the campaign mail's case tag instead of repeating the indicators.
- **PGP and S/MIME:** not needed for TLP:CLEAR or TLP:GREEN. A TLP:AMBER section with tokens should be encrypted to the published key. Our mail path has no encryption **(to check)**, so until it does, the tokens stay out of the mail and go only through a signed, expiring archive link (brand doc question 5).

### 3.6 Public pull feed (shape C)

- **Routes:**
  - `/feeds/misp/manifest.json` plus `/feeds/misp/<event-uuid>.json`, one MISP event per campaign in the standard MISP feed layout, so any MISP instance can add it as a feed;
  - `/feeds/phishing.csv`: url, first_seen, last_seen, state, campaign, brand.
- **Content:** only live, confirmed, non-retracted sites. Attributes: `url`, `domain` (attacker-registered only), `ip-dst`, `sha256` kit files with comment, `telegram-bot-id` / `discord-webhook-id` as `text` with a type comment, crypto wallets (`btc` or `text`), the campaign link, and the screenshot link. **No tokens, chat IDs or IBANs.** Tag `tlp:clear`.
- **Event UUIDs** are derived deterministically from the campaign id, so a merged campaign's event is closed with `merged_into` in its info.
- **Caching:** rendered from the dossier with HTTP caching (ETag on the latest member change).

### 3.7 State shown

- **Case page, Reports tab:** feed routes appear like Netcraft today, with role `blocklist` and their decisions (Spamhaus "Listed (DBL)", eCX "Received, ID 123456"). `provider_stats/organisation.ts` gets `spamhaus`, `apwg` (keys `ecx_*` and `apwg_mail`), `openphish` and `cert-bund`. The stale `google-safe-browsing` entry is removed.
- **Operator campaign page:**
  - the brand doc's generic mail list shows the CERT-Bund thread;
  - a "Shared with" block lists each campaign-level feed route with its count of new versus shared indicators;
  - a link to the campaign's MISP event.
- **Public campaign page:** `CampaignReports.tsx` gets "Shared with Spamhaus, APWG eCrime eXchange and CERT-Bund" with dates and states, never mail text. A site's `blocklisted` state now also comes from a Spamhaus listing.

### 3.8 Failure handling

This is all existing executor behaviour: pre-marker failures retry, post-marker ambiguity uses `findSubmission`, `RetryLater` handles 429, and `NeedsHuman` handles revoked keys. A feed outage must never block takedown routes, because feed routes are independent supplemental routes. A disabled feed (`available()` false) creates no routes. Routes already pinned to it settle as `needs_human` when its key disappears.

### 3.9 Configuration

| Variable | Used by | Missing |
|---|---|---|
| `SPAMHAUS_SUBMISSION_API_KEY` | Spamhaus | provider unavailable |
| `ECX_API_KEY`, `ECX_API_BASE` (production or sandbox; no default, fails clearly when unset) | eCX | unavailable |
| `APWG_REPORT_MAIL_ENABLED` | APWG mail | off |
| `CERT_BUND_SHARING_ENABLED` | CERT-Bund drafting job | button only |
| `PUBLIC_FEEDS_ENABLED` | pull feed routes | 404 |

Public intake addresses (`reportphishing@apwg.org`, `certbund@bsi.bund.de`) are published facts in pinned definitions with their source URL, as `escalation/recipients.ts` does. They are not personal endpoints.

## 4. Reuse without duplication

- **Per-site feeds are ordinary supplemental providers.** They get one directory each under `abuse/providers/` and one line in `submission_registry_default.ts`. The resolver, executor, receipts, duplicate adoption, correspondence polling and the case page need no feed-specific code. The only contract additions are generic optional members, each with a second user planned:
  - `fixedMailbox` (APWG and OpenPhish);
  - `markInactive` (eCX now; Netcraft has no such endpoint);
  - `withdraw` (eCX, and retraction for any future API).
- **Campaign routes:** the brand doc's service becomes `src/lib/campaign/outbound/`, a recipient-agnostic service:
  - `prepareCampaignMail(campaignId, recipient)` and `prepareCampaignSupplement(...)`;
  - `unsharedMembers(registryKey, members)` / `unsharedValues(registryKey, values)`;
  - `campaignApiRoute(campaignId, provider, values)` for automatic shape-B API routes.

  Brand mails (`brand:<id>`), the CERT-Bund mail (`share:certbund`) and eCX campaign records (`share:ecx_crypto`, `share:ecx_domain`) are its recipients. Each recipient owns only its draft or payload builder. The dedup key is the member key for mails and the indicator value for API records, read from the route snapshot. No new table is added.
- **One serializer:** `campaign/dossier/misp.ts` builds the MISP event, used by the pull feed and the CERT-Bund attachment. The CSVs remain `dossierAttachments`.

## 5. Legal and risk notes

- **Basis:** Art. 6(1)(f) GDPR. Abuse desks, blocklists and threat-intel exchanges are the parties whose interest carries indicator sharing; see Recitals 47 and 49 and NIS2 Recital 121 in [data-protection-perpetrator-data.md](../research/data-protection-perpetrator-data.md). The US recipients (APWG, Spamhaus Technology, OpenPhish) need a transfer basis recorded per definition (`transferBasis`, as the brand doc proposes). Spamhaus is Swiss/UK, which has adequacy; verify. The datenschutz page must list the new recipients. Today it names only Netcraft and Google Safe Browsing, and the GSB entry is stale.
- **Synthetic data only:** every value our visits entered is a canary. A payload builder must never include form field values. Test this (canary leak test).
- **Attacker-published tokens:**
  - Bot tokens and webhook URLs grant access to victims' stolen data. Sharing them with a CERT or LE is defensible. Publishing them in feeds is not: anyone could read victim data or destroy evidence.
  - Feeds get IDs only. Tokens go only in TLP:AMBER sections to CERT-Bund, and only encrypted or via an expiring private link.
  - We never use the tokens (§ 202a StGB).
  - eCX notes carry bot IDs, not tokens. eCX is a closed community under a DSA, but its members include vendors.
- **TLP:**
  - Anything already on the public campaign page is TLP:CLEAR.
  - The CERT-Bund mail is TLP:GREEN as a whole, because it carries our assessment and the campaign links before the page is indexed.
  - Tokens, chat IDs and IBANs are TLP:AMBER, and AMBER+STRICT is not needed.
  - The pull feed is tagged `tlp:clear` and contains only CLEAR data.
- **False positives:** feeds amplify mistakes, since a listing blocks a domain for millions. Only routes of confirmed reports are submitted, the same bar as takedowns. Platform tenants are never submitted as their platform's domain, and popular domains never as domains. Retraction withdraws in eCX and shows manual steps for the others.
- **APWG membership:** the DSA binds the member organisation. phishing.support has no legal form ([criminal-referral.md](criminal-referral.md)), and APWG requires an organisational mail domain. `phishing.support` itself qualifies technically, but the operator signs the DSA personally (open question 3).
- **DBL side effect:** our own mails naming a listed domain bounce. This is covered by defanging (section 3.2).

## 6. Implementation steps

Each step lands green. Steps 1 and 2 are independent of the brand doc. Step 5 needs its `campaign/outbound` service.

1. **Contract additions.** `submission_contracts.ts`: `fixedMailbox`, `markInactive`, `withdraw`. Resolver: `fixedMailbox` → `email` route (`resolver/index.ts`, `providerSupplementalRoute`). Liveness worker and `retraction/retract.ts` call the new members generically.
   - Tests (temporary DB, integration style): a supplemental fixed-mailbox definition yields one `email` route with the pinned address and no `manual_unroutable` beside it; `markInactive` is called once per route with a receipt when a site goes down, and never twice; retraction calls `withdraw` and records the event; a provider without these members is untouched.
2. **Spamhaus provider.** `providers/spamhaus/{definition,payload,api,submission,inbound}.ts` plus registry and organisation entries.
   - Tests with a fake fetch, as in `netcraft/submission.test.ts`:
     - payload choice: registered domain vs platform tenant (`x.onrender.com` → URL) vs popular domain vs IP vs email >150 KB;
     - reason length cap;
     - no canary values in the reason;
     - `200`/`208`/`400`/`401`/`429` mapping;
     - `findSubmission` after a dropped connection finds the submission and never submits twice;
     - `fetchCorrespondence` paging and the 30-day `final`;
     - `listed` → `blocklisted` site state on the public view;
     - `available()` false without the key creates no route, and a pinned route then settles `needs_human`;
     - the definition pin test.
   - Before enabling: an audit test that every outbound mail template defangs reported hosts.
3. **APWG reportphishing mail.** `providers/apwg_mail/definition.ts` (`fixedMailbox`, `forward_attachment`).
   - Tests: the .eml is attached unmodified apart from the existing recipient redaction; the To/Cc of the reported message are redacted; one route per email target; a duplicate email submission joins the existing report and is not mailed again; the approval gate follows the configuration.
4. **Public pull feed.** `campaign/dossier/misp.ts` plus `src/app/feeds/misp/manifest.json/route.ts`, `[uuid]/route.ts` and `src/app/feeds/phishing.csv/route.ts`.
   - Tests: the event validates against the MISP core format (fixture of the expected JSON); deterministic UUIDs; a merged campaign's event is closed; retracted and taken-down sites are excluded from the CSV; **no token, chat ID or IBAN in any output** (property test over fixture campaigns with all indicator kinds); ETag changes only when members change.
5. **CERT-Bund campaign mail** (after the brand doc's step 4). `campaign/outbound/recipients/certbund.ts` and `sharing/drafts.ts`, with a threshold rule, TLP markings and the MISP attachment.
   - Tests (temporary DB): threshold met and not met; supplements carry only unshared members across a merge and a split; a discarded draft counts as unshared; the weekly cap; the approved text is sent byte for byte with attachments; a reply with the case tag correlates; the escalation `certDraft` cites the campaign mail when the site was in it.
6. **UI.** The "Shared with" block on `/operator/campaigns/[id]`, the public `CampaignReports.tsx` row, and the Reports-tab labels.
   - Tests: the `public_view` shape shows states and never mail text or tokens.
7. **eCX** (after access).
   - First `providers/ecx_phish/*`, tested against fixtures from the OpenAPI spec: field mapping; confidence 100 vs 90; `409` → search → adopt id; `429` backoff; `markInactive` → PUT status; `withdraw` → PUT confidence 0; path tenants keep their path.
   - Then the campaign records `share:ecx_crypto` and `share:ecx_domain` via `campaignApiRoute`: dedup by value across campaign reports; IBANs never sent; notes carry IDs, not tokens.
   - Finally one manual sandbox run before the production key is set.
8. **Later:** OpenPhish digest (`fixedMailbox` `url_digest`), the SmartScreen form through the portal agent, Chainabuse, Phishing-Radar.
9. **Docs and cleanup:** README (remove the stale Google Safe Browsing mentions at lines 366, 447 and 525), the `datenschutz` recipients list, and this doc's status.

**Verification:** `bun test` for the touched areas, typecheck and `knip`. Then, on production and read-only, a dry run of how many current sites each feed would receive, and how many are platform tenants versus registered domains. After that, enable Spamhaus, check the first 20 receipts and their `listed` state after 24 h, then enable the rest.

## Open questions for the user

1. **Automatic submission to machine-intake mailboxes** (`reportphishing@apwg.org`, later `report@openphish.com`): allow them without per-mail approval, like the APIs? Or approve each one?
2. **CERT-Bund first contact:** will you send one personal mail to `certbund@bsi.bund.de` before the automated drafts start? It would ask whether they want campaign reports for phishing **not** hosted in Germany, which format (CSV, MISP, or a MISP feed URL they pull), TLP expectations, and English or German. Should the drafts be English (as the evidence archive is) or German?
3. **APWG eCX:** apply as Accredited Reporter ($1,500 a year, NGO discount "sometimes") or for the Researcher Data Grant (read access; submission rights unclear), from an `@phishing.support` address, signing the DSA personally? Also ask them whether Accredited Reporter may POST to `/phish` and `/cryptocurrency-addresses`.
4. **Public pull feed** (MISP plus CSV, TLP:CLEAR, no tokens): build it? It is the only no-permission way to reach CERTs and CT-blind detectors.
5. **CFLW/BigPhish:** offer them the feed by a first-contact mail? They have no intake, but they work with the Dutch police and have the platform-tenant blind spot.
6. **Google Web Risk Submission API:** worth a sales enquiry (unlikely for a non-customer), or drop GSB for good and rely on Netcraft and Spamhaus?
7. **Spamhaus account:** create the free Threat Intel Community account and API key and set `SPAMHAUS_SUBMISSION_API_KEY`? This is a sign-up only you can do.
8. **Tokens to CERT-Bund:** send tokens at all (TLP:AMBER, encrypted or private link only), or IDs only like the feeds? This depends on brand doc question 5.
