# Design: reporting campaigns to the impersonated brand owners

Status: implemented 2026-12-06 (see "Implementation notes" at the end). An additional channel next to the criminal referral of [criminal-referral.md](criminal-referral.md), which stays.

## Why

The Zentralstelle Cybercrime Bayern (ZCB) answered that a criminal complaint from phishing.support is not useful without a Bavarian or German link, which is normally the victims' residence. phishing.support enters only synthetic data, so it is a tipster, not a victim, and it gives no German authority jurisdiction.

The impersonated brand is in a different position:

- it knows the victims;
- it has fraud and legal teams that file criminal complaints as the injured party, and that complaint creates jurisdiction;
- it runs its own takedown programme, often through a vendor;
- it sometimes sues kit operators. Meta sued the operators of about 39,000 phishing sites in N.D. Cal. in December 2021 ([TechCrunch](https://techcrunch.com/2021/12/20/meta-files-federal-lawsuit-to-uncover-individuals-running-a-phishing-scam-on-its-platforms/)). Microsoft's DCU seized 338 RaccoonO365 domains under an SDNY order in September 2025 ([Microsoft](https://blogs.microsoft.com/on-the-issues/2025/09/16/microsoft-seizes-338-websites-to-disrupt-rapidly-growing-raccoono365-phishing-service/)).

The campaign dossier that was built for the authorities therefore also goes to the brand owner.

**Success measures:** the number of brands that acknowledge a campaign report, the takedowns that follow a brand report, and the brands that ask for more. The number of mails sent is not a measure.

## 1. Research: how each brand wants phishing reported

Checked 2026-12-06. Status values:

- **verified**: read on the brand's own page in this session; the quote is in the note.
- **reported**: only a search summary of the brand's page, or a secondary source.
- **none**: no channel found.

No brand publishes an attachment size limit. No brand states publicly that it forwards third-party reports to law enforcement. PayPal's own page tells reporters to go to IC3 and the police themselves ([paypal.com/us/security/report-fraud](https://www.paypal.com/us/security/report-fraud)). Every channel below is an intake for consumers forwarding single mails. None says it accepts campaign-level evidence; none forbids it either.

| Brand | Contact | Channel | Status and source | Formats, notes |
|---|---|---|---|---|
| PayPal | phishing@paypal.com | mail | verified ([report-fraud](https://www.paypal.com/us/security/report-fraud); help164 names emails *and websites*) | Forward the whole mail. `spoof@paypal.com` is legacy. Already in `escalation/recipients.ts`. |
| DHL / Deutsche Post | phishing@dhl.com | mail | verified ([dhl.com/de-de Betrugserkennung](https://www.dhl.com/de-de/home/fusszeile/betrugserkennung.html): "spezielle Anti-Abuse-Mailbox", reports "Internetadresse (URL)" explicitly) | Mails as attachments with full headers. "geht jeder Meldung … nach, reagiert … im Allgemeinen nicht": expect no answer. The NL/BE `phishing-dpdhl@dhl.com` and the old deutschepost.de page lead to the same team. Already in recipients.ts. |
| Apple | reportphishing@apple.com | mail | verified ([support.apple.com/102568](https://support.apple.com/en-us/102568), dated 2026-06-15) | The page covers mails and SMS only; fake websites are not named. Already in recipients.ts. |
| Netflix | phishing@netflix.com | mail | verified earlier ([docs/research/escalation-recipients.md](../research/escalation-recipients.md)) | Accepts links to fake sites. Already in recipients.ts. |
| Meta (Facebook, Instagram, WhatsApp) | phish@fb.com | mail | reported (search summary of [facebook.com/help/434918221794966](https://www.facebook.com/help/434918221794966); the fetch was blocked) | The address is named for phishing *emails*. Brand Rights Protection and the IP form are for rights holders only, so they are not open to us. Meta's legal and platform-enforcement team (the 2021 suit) has no public intake. |
| Microsoft | [report-unsafe-site form](https://www.microsoft.com/en-us/wdsi/support/report-unsafe-site-guest) | web form, up to 100 URLs or a .txt upload, category "Phishing" | reported | It feeds SmartScreen, not a takedown or legal team. `phish@office365.microsoft.com` is for mails only (reported); `reportphishing@microsoft.com` bounces (reported). DCU has no public intake (reported). |
| Amazon | reportascam@amazon.com | mail | reported (search summary of [amazon.com help G4YFYCCNUSENA23B](https://www.amazon.com/gp/help/customer/display.html?nodeId=G4YFYCCNUSENA23B): "if you … don't have an account") | `stop-spoofing@amazon.com` is for spoofed mail and was dropped earlier for that reason. Customers use amazon.com/reportascam with a login. |
| Sparkassen (all regional Sparkassen) | warnung@sparkasse.de | mail | verified ([sparkasse.de S-CERT](https://www.sparkasse.de/service/infocenter/s-cert.html): "zur Bewertung weiter"; S-CERT then publishes warnings) | No reply. S-CERT itself (SIZ GmbH, Bonn) is at `s-cert@s-cert.de` (reported, [s-cert.de](https://www.s-cert.de/)). It is the team that acts, but it does not advertise that address for reports. |
| Volksbanken Raiffeisenbanken | none central | — | none. Each bank is independent and tells customers to contact their own bank ([vb-rb.de](https://www.vb-rb.de/service/sicherheit/phishing-meldungen.html), verified). `phishing@vr.de` appears only in blogs. No Atruvia CERT intake found. | Directory entry with no channel; see the fallback in section 2. |
| ING Deutschland | betrug@ing.de | mail | verified ([ing.de/hilfe/notfall](https://www.ing.de/hilfe/notfall/)) | Forward as attachment. An older page names info@ing.de. |
| DKB | phishingverdacht@dkb.de | mail | verified ([dkb.de FAQ](https://www.dkb.de/fragen-antworten/wie-melde-ich-eine-phishing-mail-oder-eine-verdaechtige-sms)) | Mails and SMS only; websites are not named. |
| Commerzbank | none | — | none. Its help pages give hotlines only ([phishing](https://www.commerzbank.de/hilfe/sicherheit-onlinebanking/phishing/), reported). | No channel. |
| N26 | support@n26.com | mail | verified ([support.n26.com](https://support.n26.com/en-eu/security/account-protection/what-is-phishing): for fake sites "copy it and send an email to support@n26.com") | General support mailbox, English. |
| Deutsche Bank | security.db@db.com | mail | verified ([deutsche-bank.de FAQ](https://www.deutsche-bank.de/pk/service-und-kontakt/services/fragen-antworten/online-banking/was-soll-ich-tun-wenn-ich-eine-phishing-e-mail-erhalten-habe.html), dated 2026-10-14) | Mails. |
| Postbank | missbrauch@postbank.de | mail | verified ([postbank.de](https://www.postbank.de/themenwelten/wissen-leben/betrugsmaschen/phishing-mails-erkennen.html): report a fake Postbank *website* "so the bank can act against it") | |
| Deutsche Telekom | abuse@telekom.de | mail | reported ([telekom.com abuse page](https://www.telekom.com/en/about-us/data-privacy-and-security/fighting-fraud-and-spies/abuse): "misuse of Telekom services"). `phishing@telekom.de` appears only in blogs. The help page names no address (verified). | Mark as low confidence. Telekom's registrar names `sece.leitstellenservice@telekom.de` for law enforcement only. |

### Aggregator routes that brands consume

- **Netcraft:** every site is already submitted through the Reporting API (`abuse/providers/netcraft`). Netcraft's takedown service works for brands that are its customers, but which brands those are is not public (unverified). Netcraft stays and needs no change.
- **APWG eCX:** this is the industry exchange that banks and brands read. Access requires membership ($1,500 "Accredited Reporter" up to $15,000) or the Cybercrime Researcher Data Grant for NGOs and research, applied for at membership@apwg.org ([apwg.org/membership](https://apwg.org/membership), [research grant](https://apwg.org/membership/research)). The grant gives read access; whether grant holders can submit is unclear. `reportphishing@apwg.org` only feeds blocklists. **Human step:** apply. Build the eCX submitter only after access is granted (phase 3).
- **Verbraucherzentrale NRW Phishing-Radar** (phishing@verbraucherzentrale.nrw) takes consumer mails, not sites. It does not fit.
- **phish.report** has a contact database for hosters, not for brands, and no documented API for brand contacts.

### What this means

1. **Mail is the channel for nearly every brand.** These are triage mailboxes run by fraud or anti-abuse teams. A short cover mail that a human reads in 30 seconds, with a link to the full evidence, fits them better than a dossier in the body.
2. **Expect no replies** from DHL and the Sparkassen. Acknowledgement is therefore a weak measure; a takedown after the report is the stronger one.
3. **For the legal value, the campaign view matters:** linking indicators, number of sites, period, exfiltration backends and payment receivers. That is what a fraud team needs to file one complaint for many victims instead of one per customer.
4. **Brands without a known mailbox** (Volksbanken, Commerzbank, any brand not yet in the directory) are found by automatic discovery (section 2), not by human first contacts.
5. **APWG eCX and human first contacts are not pursued** (decision 9).

## Decisions (2026-12-06)

1. The criminal-referral feature **stays**. Brand reporting is an additional channel next to the authority complaints, and nothing of the referral is removed.
2. Brand mails are **sent automatically**, with no operator approval, like takedown mails.
3. The cover mail is in the language of the inbox. These intake mailboxes take English, so it is **English for every brand**.
4. **Unknown brands are discovered automatically.** The production job finds the brand's published channel, verifies it, and writes it straight into the brand directory, a database table. It takes effect at once, with no pull request and no deploy.
5. Brand mails **link the public `evidence.zip`** as it is, tokens and IBANs included.
6. Supplements are sent **at most weekly** per brand and campaign.
7. In a campaign that imitates several brands, each brand gets **its own sites plus a count of the others**.
8. The escalation ladder's **per-site brand mail at day 7 is removed**.
9. **No human first contacts and no APWG application.**
10. Channels marked "reported" (Meta, Amazon, Telekom) are **used now**.

## 2. Data model

### Decision: campaign-level, in the campaign report, not in the per-site takedown pipeline

Three options were considered:

| Option | What | For | Against |
|---|---|---|---|
| **A. Per campaign and brand (chosen)** | One mail per brand per campaign, then weekly supplements with the new sites. Each is a route on the campaign's existing report (`abuse_reports.campaignId`), next to the authority routes. | The brand gets the operator-level picture its legal team needs. Every site is already a campaign (singletons included, `cluster.ts`), so nothing is missed. Mail delivery, reply correlation, the case tag and the attachments are reused. | A singleton campaign sends a one-site mail. |
| B. Per brand daily digest across campaigns | One mail per brand per day, grouped by campaign. | Fewest mails. | It needs a fourth kind of report owner, and replies then concern many campaigns. |
| C. Per site, as a takedown route | A brand route on every site report. | Fastest takedown. | The campaign view is lost, it floods brand mailboxes, and it duplicates Netcraft. |

The per-site brand draft in the escalation ladder's `oversight` step (`escalation/run.ts:169`, `brandDraft` in `notice.ts`) is removed (decision 8). The campaign report reaches the brand from day 0, and a site still online goes into the next supplement.

### Brand directory: a database table

The directory is the table `brand_owners` (`src/lib/brand_report/schema.ts`, repository `directory.ts`). It replaces `BRAND_PHISHING_MAILBOXES` in `escalation/recipients.ts`. The table is the only source: the entries researched by hand in section 1 and the Sparkassen pattern are inserted by the migration that creates the table.

Every write goes through one function, `saveBrandOwner(entry, actor)`. It validates with the zod schema below, then checks:

- the regex compiles;
- no domain belongs to another entry;
- the address's domain is one of the entry's domains, except for entries the operator researched by hand.

It then writes the row and appends a row to `brand_owner_changes`: actor (`operator`, `discovery` or `migration`), old and new values, source, quote and time. An entry is never deleted; it is disabled (`enabled = false`), so routes and history keep pointing at it.

```ts
const brandOwner = z.object({
	id: z.string().regex(/^[a-z0-9-]+$/),        // "dhl", "sparkassen", "paypal" (primary key)
	name: z.string(),                            // as the mail addresses it: "DHL Group"
	/** Registrable domains of the brand's official sites; the verdict's officialUrl must be on one of them. */
	domains: z.array(z.string()).min(1),         // ["dhl.com", "dhl.de", "deutschepost.de", "dpdhl.com"]
	/** For federated groups whose members have their own domains, e.g. "^sparkasse-[a-z0-9-]+\\.de$". */
	domainPattern: z.string().optional(),
	channel: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("email"), address: z.string().email() }),
		z.object({ kind: z.literal("form"), url: z.string().url(), maxUrls: z.number().optional() }),
		z.object({ kind: z.literal("none"), advice: z.string() }),
	]),
	confidence: z.enum(["verified", "reported"]),
	source: z.string().url(),                    // the page that names the channel
	/** The page's own words naming the channel, verbatim. */
	quote: z.string(),
	checkedAt: z.string(),                       // ISO date
	addedBy: z.enum(["migration", "operator", "discovery"]),
	enabled: z.boolean(),
});
```

In the table, `domains` is a separate table `brand_owner_domains` (domain primary key, owner id). That makes the lookup by registrable domain indexed and two entries claiming one domain impossible. `channel` is stored as JSON.

There is no language field (decision 3).

**Why a table, not a file in the repository:** discovery writes entries without review (decisions 2 and 4), so a file in the repository would no longer buy a review. It would cost:

- a production GitHub token with push rights to main, which can change any file that is built and deployed;
- a commit, CI and a deploy with a restart for every brand;
- a startup hash check to notice new entries.

The table works at once and needs no repository access. You can disable, correct or add entries on the operator page, and `brand_owner_changes` keeps the history with source and quote that git would have kept.

### Automatic discovery of unknown brands (decision 4)

A job `discover_brand_channel:<registrableDomain>` is queued whenever a campaign site names a brand whose official domain matches no directory entry. It runs once per domain; a domain where nothing was found is tried again after 30 days.

1. **Find candidates.** OpenAI Responses with `tools: [{ type: "web_search" }]`, as in `abuse/followup/agent.ts`, is asked for the address or form the brand itself publishes for reporting phishing or fake websites, with the page URL and the verbatim sentence. A fixed JSON schema shapes the answer: channel, source URL, quote and brand name. In parallel, the existing fetchers of `abuse/funnel/recipients.ts` read the brand's own `/.well-known/security.txt` and likely pages (`/security`, `/sicherheit`, `/phishing`, the help or contact pages linked from the home page).
2. **Verify in code; the model only proposes.**
   - The source URL's registrable domain must be one of the brand's own domains: the verdict's official domain or one the brand itself redirects to.
   - The page is fetched through `fetchThroughPublicRedirects`, and the quote and the address must appear literally in its text, after HTML-to-text and whitespace normalisation.
   - The address's domain must be one of the brand's own domains. A brand that names `phishing@verbraucherzentrale.nrw` is not a brand channel and is rejected.
   - A `security.txt` contact is accepted only if its page or the quote names phishing or fraud, because security.txt is for vulnerability reports (`escalation-recipients.md` §5).
   - Passing all checks makes the candidate `confidence: "verified"`. A candidate that fails a check is dropped, never stored as "reported". Hand-researched entries keep their "reported" status.
3. **Write the entry.** `saveBrandOwner(candidate, "discovery")` stores it with `addedBy: "discovery"` and `enabled: true`. If the brand's domain turns out to be a new member of an existing group, the domain is added to that entry instead of creating a second one.
4. **Send at once.** In the same transaction, `draft_brand_reports` is queued for every campaign that has a site matching the new entry, under the backlog rule of section 4. Any change to an entry (operator or discovery) queues the same job for the campaigns it affects.

The new table `brand_channel_discoveries` records each attempt:

- `domain` (primary key);
- `brandName`;
- `status`: `found`, `none`, `rejected` (a candidate failed verification; the reason is kept) or `failed`;
- `ownerId` (when found), `candidate` (JSON), `rejection`, `checkedAt`, `nextAttemptAt`.

A brand group with several domains (Volksbanken, Sparkassen) is found per member bank's own domain. Each regional bank that publishes its own mailbox gets its own entry. A `domainPattern` entry, such as Sparkassen to `warnung@sparkasse.de`, is added by hand once, and it then covers every member before discovery runs.

### Mapping the verdict to a brand

- **Input:** each site's `verdict.impersonates = { name, officialUrl }`.
- **Primary match:** the brand of a site is the directory entry whose `domains` contain `registrableDomain(officialUrl)`, or whose `domainPattern` matches it.
- **No name matching.** Names come from an LLM. `isSameBrand` (`website/brand.ts`) uses names only to merge verdicts, never to choose a recipient.
- **Guard:** reuse the guard of `campaignBrand` (`campaign/guidance.ts`). An `officialUrl` whose domain the campaign itself uses (a site host, or a non-brand-owned data destination) is never a brand, and it is not sent to discovery either. That logic moves into one shared function, `brandDomainOf(dossier, site)`, used by guidance, brand reporting and discovery.
- **Several brands in one campaign** (multi-brand kits): each matched brand gets its own mail, listing only the sites that imitate it, plus one sentence saying that the same operator runs N further sites imitating other brands, with the public campaign link (decision 7).

### Form and no-channel brands

These are entries with `channel.kind` `"form"` (Microsoft) or `"none"`. Nothing is sent. The operator campaign page shows the form URL and a copy-ready text (the URL list and the summary), and a "mark filed" action using the pattern of the ICANN complaint (`escalation/manual.ts`). Filing Microsoft's form through the generic portal agent (`abuse/portal`) is a later step.

### De-duplication

- The unit is **(brand, campaign member)**: a member is `memberKey` (submission and site report), not `submissionId`. A case whose chain confirmed two sites is two members; `reportedSubmissionIds` would treat them as one.
- **First mail:** `brand_report`, with all the members matched to that brand.
- **Supplements:** `brand_supplement`, with the members no sent mail to that brand has carried yet.
- **Across merges and splits:** clustering merges and splits campaigns. `unreportedSites` today looks only at the current campaign's report, so after a merge, sites reported under the absorbed campaign would be sent again; after a split, the new part would be reported again. The new rule: a member counts as reported to a recipient if *any* route with that registry key carries its member key, on any campaign report. This is one query over `abuse_provider_routes` by registry key, reading the snapshot member keys. The same helper replaces `unreportedSites` for authorities, which have the same bug.
- A route that failed delivery does not count as reported.

### Storage

The new tables are `brand_owners`, `brand_owner_domains`, `brand_owner_changes` and `brand_channel_discoveries` (all above). A brand mail is a route on the campaign report:

| Field | Value |
|---|---|
| `providerRegistryKey` | `brand:<brandId>` |
| `routeKey` | `brand:<brandId>:<n>` |
| `resolutionSnapshot` | `{ brandMailKind: "brand_report" \| "brand_supplement", memberKeys: [...] }` |
| `resolverProvenance` | `{ source: "brand_directory", brandId, brandSource, confidence }` |
| `providerRole` | the new role `brand` in `provider_stats/role.ts`, mapped from `brand_directory`. `authority` stays for authorities, CERTs and DSA notices. |
| status | starts as `queued`, not `awaiting_approval`, so the normal mail worker sends it (decision 2) |
| target | the existing `campaign` target type |

Referral snapshots move from `submissionIds` to `memberKeys` as well. A migration rewrites the existing referral routes' snapshots, so no code reads both forms.

## 3. Content

**Language:** English for every brand, including the cover mail (decision 3). The archive is English already.

**Cover mail** (`brand_report/drafts.ts`). It is short: a fraud analyst triages it in 30 seconds.

1. **Subject:** `Phishing campaign impersonating <Brand>: <n> sites, <first>–<last> [PS-xxxxxxxx]`. The case tag lets replies correlate.
2. **Opening:** who we are. phishing.support is a free reporting service that confirms reported sites with synthetic data only and reports them to hosters and registrars. Why we write: as the impersonated brand, you know the victims, and your fraud team can act on the campaign as a whole.
3. **Summary:** what the sites do (from `campaign.summary`), the data they ask for (`requestedFields`), the page language and the visitor region.
4. **Linking indicators:** from `describeIndicatorEnglish`, existing code:
   - identical kit files with SHA-256;
   - exfiltration backends: collector hosts with endpoint URLs, Telegram bot id, username and chat id, Discord webhook;
   - payment receivers;
   - delivery commands.
5. **Sites:** at most 25 in the body, the rest in `sites.csv`. Each line: URL, first seen, the page's own words (the verdict quote), takedown state per provider.
6. **Brand-owned endpoints** (`dataDestinations[].brandOwned`): the kit posts the victim's data straight to the brand's real API from the phishing origin. The brand can block on `Origin`/`Referer` from these hosts, and this is the most actionable fact for a brand. It gets its own paragraph.
7. **Evidence:**
   - the link to the public `/campaigns/<id>/evidence.zip` (decision 5), which holds per-site MHTML, screenshots, visit records, RFC 3161-stamped manifests and our provider correspondence;
   - the public campaign page;
   - attached `sites.csv` and `indicators.csv`, a few kB each, existing `dossierAttachments`.

   No ZIP is attached: no limits are published, and corporate gateways often stop at 10–25 MB.
8. **Tokens:** a fixed sentence: "We have not used the bot and webhook tokens the pages published; using them may itself be an offence. They identify the accounts for a request by law enforcement."
9. **Ask:** use it for your takedown and fraud processes, and tell us whether a different address or format suits you better. Replies reach us directly.
10. **Signature:** the shared `SIGNATURE` of `abuse/host_move/notice.ts`.

A **supplement** has the same structure, restricted to the new members and the indicators that link them, and refers to the first mail by date and case tag.

**Reuse, no duplication:**

- `buildDossier` and `buildReferralDossier` stay the single source.
- `archive.ts`, `archive_text.ts` and `dossierAttachments` are used unchanged.
- The brand draft only adds a brand filter (`sitesOf(dossier, brand)`).
- `siteLine` and `campaignSummary` in `render.ts`/`drafts.ts` are German for the authorities. The English counterparts already exist in `archive_text.ts` (`siteAnalysisText`, `reportLine`) and are factored out for the cover mail, instead of a third copy.

## 4. Flow and UI

### Sending (automatic, decision 2)

A job `draft_brand_reports:<campaignId>` (dedupe key per campaign) is queued:

- from `link_campaign` when a confirmed member joins a campaign;
- from the campaign sweep;
- after a directory change (section 2).

**Backlog (confirmed):** when the feature is switched on, and when a new entry appears, only campaigns with a site still online or seen in the last 30 days are reported. Those reports are spread under the daily cap per brand.

For each matched brand with an email channel, the job does one of three things:

- **No sent `brand_report` yet:** it creates the `brand_report` route with status `queued`. The mail worker sends it from support@phishing.support like a takedown mail.
- **A report exists, there are unreported members, and the last mail to that brand on that campaign is at least 7 days old** (decision 6): it queues a `brand_supplement`.
- **Otherwise:** it re-queues itself for the moment the week is over, with the job's dedupe key, so one pending supplement covers every site that joined during the week.

**Safety in place of approval:**

- The mail text is generated only from stored data.
- `allowedUrls` is checked as for approved drafts: every URL in the body must be a site URL, the campaign or evidence link, or the brand's source.
- A global cap of `BRAND_MAILS_PER_DAY` mails per brand (default 20) protects the brand's inbox from a clustering bug. Mails over the cap are held to the next day and logged as an incident through the existing monitoring.

**Manual buttons:** "Send report now" and "Send supplement now (n new)" per brand on `/operator/campaigns/<id>`. They call the same service and also skip the weekly wait. The route is `POST /api/operator/campaigns/[id]/brand-reports` with `{ action: "report" | "supplement", brandId }`.

### Reply tracking

Reuse the case tag and the IMAP correlation (`abuse/mail/correlation.ts`, `worker/mail.ts`). Brand routes have no approval draft, so their replies run through the normal provider reply path:

- an accepting reply → `acknowledged`;
- a rejection or not-monitored reply → `provider_rejected`;
- a bounce → `delivery_failed` through `settleDeliveryFailure`.

Two parts of that path must be skipped for `brand:` routes, because they are provider workflows:

- "Use our form" links (`not_monitored`) do not start the portal agent. They are shown to the operator.
- A bounce does not route to a "next contact".

A brand reply that names another address ("please use X") is shown to the operator, who updates the directory.

### Operator campaign page

A **"Brand owners"** section next to "Criminal referral" shows one card per matched brand:

- name, channel, confidence and source link;
- sites matched and sites still unreported;
- the state of the last mail and when the next supplement is due;
- the manual buttons;
- for form and no-channel brands, the copy text and "mark filed";
- for unknown brands, the discovery state (searching, nothing found and when it retries, or rejected with the reason).

The mail thread list shows referral and brand mails together, labelled by kind.

### Public campaign page (`/campaigns/<id>`)

`CampaignReports.tsx` gets a brand row, role "Brand owner": "Reported to DHL's anti-abuse team on 6 Dec 2026, acknowledged / no answer yet". Only the state is public, never the mail text.

The visitor guidance (`WhatToDo.tsx`) says "we told <Brand>'s fraud team", which also tells victims to contact the brand. `public_view.ts` reads brand routes from the campaign report.

### Operator campaigns list

A **"Brand directory"** page (`/operator/brands`) has three parts:

- the entries with their channel, confidence, source, quote, who added them and when, and the mails sent and bounced per entry;
- a form to add, edit, disable or enable an entry (source and quote are required) and a "re-run discovery" button;
- the brands without an entry, with campaign and site counts and their discovery state.

An entry whose mails bounce twice in a row is disabled automatically. That is logged as a change by `discovery` and appears on the page. A filter shows campaigns with a brand mail that failed delivery.

## 5. Legal and risk notes

- **Legal basis:** Art. 6(1)(f) GDPR. The impersonated brands are among the specific third parties whose interests carry systematic reporting ([data-protection-perpetrator-data.md](../research/data-protection-perpetrator-data.md), EDPB 1/2024 para. 20). Brand names and logos are not personal data.
- **Transfers:** PayPal, Apple, Meta, Amazon and Microsoft are US companies. Record the transfer basis per directory entry (`transferBasis`: EU, adequacy, DPF or Art. 49(1)(d)), as that research asks for providers. Discovery fills it from the brand's country of seat when known; otherwise it stays empty and the directory page flags it.
- **Data minimisation:** each brand gets only the sites that imitate it. Other brands' sites appear only as a count.
- **Tokens and IBANs:** the mail links the public ZIP with live tokens and IBANs, by your decision (5). The data-protection research rates their *public* exposure as high risk; sending them to the brand adds no exposure beyond what is already public.
- **Never use harvested tokens** (no `getMe` or `getUpdates`): that is unauthorised access (§ 202a StGB). The mail says so.
- **No victim data:** visits use synthetic values only.
- **Wording:** reports describe facts and name no person as perpetrator.
- **Automatic sending:** the risk is a wrong brand match mailing a stranger. It is mitigated by matching on domains only, by the guard against the campaign's own domains, by verifying every discovered entry against the brand's own page, by the daily cap per brand, and by disabling an entry automatically after repeated bounces. You can see and undo every change on the directory page.
- **Discovery:** it fetches only the brand's own public pages. The model proposes; code verifies the literal quote and the domains before anything is written, and nothing else writes to the directory.

### What is removed

| Remove | Notes |
|---|---|
| The escalation `oversight` brand draft: `brandDraft`, `brandRecipient`, `BRAND_PHISHING_MAILBOXES`, the brand entry in the `oversight` description of `UpcomingSteps.tsx` and `policy.ts`, the `brand` label in `ApprovalsClient` | Replaced by the campaign brand report (decision 8) |
| `unreportedSites` and `reportedSubmissionIds` | Replaced by the member-key helper shared by authorities and brands |
| The section 5 brand table in `docs/research/escalation-recipients.md` | Moved into section 1 of this document, so there is one source |

Everything else of the referral feature stays (decision 1).

## 6. Implementation steps

Each step lands green on its own.

1. **Member-key dedup.** Add a helper `reportedMembers(registryKeyPrefix)` across all campaign reports and switch the referral service to `memberKeys`, with a migration for the existing snapshots. Tests with a temporary DB:
   - after a merge, absorbed-campaign members are not re-sent;
   - after a split, the split-off part is not reported again;
   - two sites of one case count as two members;
   - a failed delivery does not count.
2. **Brand directory and matcher.**

   Add:
   - the tables and their migration, seeded with the entries of section 1 and the Sparkassen pattern;
   - `directory.ts` with `saveBrandOwner`, the change log and the lookup by domain;
   - `match.ts`, with the shared `brandDomainOf` guard extracted from `guidance.ts`.

   Tests with a temporary DB:
   - officialUrl subdomains (`www.paypal.com`, `de.paypal.com`);
   - the Sparkassen pattern matches `sparkasse-hannover.de` but not `sparkasse-login.top`;
   - an officialUrl on the campaign's own host is rejected;
   - a brand-owned data destination is still allowed;
   - an unknown brand;
   - a multi-brand campaign;
   - `saveBrandOwner` refuses a bad regex, a domain owned by another entry, and a discovered address off the brand's domains, and writes no row and no change when it refuses;
   - every write logs a change with old and new values;
   - a disabled entry matches nothing;
   - the seeded entries all pass the schema.
3. **Drafts.** `brand_report/drafts.ts`, with the English site and report lines factored out of `archive_text.ts`. Tests, as pure functions over fixture dossiers:
   - only the brand's own sites, and a count of the others;
   - the 25-site cap with the CSV note;
   - the brand-owned endpoint paragraph appears only when present;
   - the token sentence appears only when tokens exist;
   - the case tag in the subject;
   - no synthetic canary values in the mail;
   - every URL in the body is allowed.
4. **Service and job.** `brand_report/service.ts` and the job `draft_brand_reports`. Integration tests with a temporary DB:
   - the first report is queued and sent with the CSVs through the mail worker (fake SMTP, as in `worker/email.test.ts`);
   - a second report is refused;
   - a supplement waits 7 days and then carries every member added during the week;
   - the "send now" button skips the wait;
   - the daily cap holds the mail over the limit;
   - a form or no-channel brand sends nothing;
   - a reply with the case tag sets `acknowledged`;
   - a "use our form" reply starts no portal agent;
   - a bounce routes to no next contact;
   - the job is idempotent, and a merged campaign sends under the surviving id.
5. **Remove the escalation brand mail.** `run.test.ts`: `oversight` drafts the CERT and DSA mails and the ICANN complaint, but no brand mail.
6. **Provider role `brand`** in `provider_stats/role.ts`, plus its stats and labels. Test: role mapping.
7. **Discovery.** `brand_report/discovery.ts` and the job. Tests with a scripted model and fetcher over a temporary DB:
   - a verified candidate is written and queues `draft_brand_reports` for the matching campaigns, which send at once;
   - a new member domain of an existing group joins that entry instead of creating a second one;
   - a quote missing from the page is dropped;
   - an address on a foreign domain is dropped;
   - a security.txt contact without phishing context is dropped;
   - two concurrent runs for one domain write one entry;
   - two bounces in a row disable the entry and log it;
   - "none" retries after 30 days;
   - a domain the campaign itself uses never triggers discovery;
   - an operator edit queues `draft_brand_reports` for the affected campaigns.
8. **Operator UI:** the brand cards, the API route, the brand directory page with its editor, and "mark filed". Tests: the overview builder over a temporary DB (cards, counts, discovery state, mixed referral and brand mail list).
9. **Public page:** the brand row in `public_view.ts` and `CampaignReports.tsx`, and the WhatToDo sentence in `copy.ts` (en and de). Test: `public_view.test.ts` shows the brand state but no mail text.
10. **Docs:** a status line in `criminal-referral.md` linking this document, and the brand table removed from `escalation-recipients.md`.

**Verification before deploy:**

- `bun test` for the touched areas, typecheck and `knip`.
- On production, a dry run of the matcher over all live campaigns, read-only: the share of sites with a directory brand, the top unmatched domains, and how many first reports the enabled job would send at once. If there is a backlog, it is spread under the daily cap.
- After enabling, check the first real sends (PayPal, DHL) for delivery and bounces.

## Implementation notes

Where the code differs from the plan above, or adds to it:

- **Modules:** `src/lib/brand_report/`:
  - `schema.ts`, `directory.ts`, `match.ts`;
  - `drafts.ts`, `service.ts`, `job.ts`, `routes.ts`;
  - `bounces.ts`, `discovery.ts`, `overview.ts`.

  The campaign report and its mail routes are shared with the referral in `campaign/mail.ts`. The guard against the campaign's own domains is in `campaign/brand_domain.ts`. The dossier stays in `referral/`, because the referral stays.
- **Migrations:** 0043 converts campaign mail snapshots to member keys. 0044 creates the directory tables, seeds the 16 brands of section 1 (Microsoft as a form; Commerzbank and the Volksbanken without a channel) and indexes `provider_registry_key`. 0045 adds `official_url` to discoveries for "search again".
- **Sending:** a brand mail is composed into a campaign-report route and approved by the service itself (`approveDraftedRoute(…, "sent_automatically")`), so delivery, reply correlation and the sender's URL checks are the same as for approved mails.
- **Triggers:**
  - `send_brand_reports` is queued 10 minutes after a site links, after the campaign description;
  - it is swept over every current campaign once per `BRAND_SWEEP_VERSION` at worker start, which is the backlog;
  - after a directory change it is re-queued for campaigns with a site seen in the last 30 days. Older campaigns that are still online are picked up by their next link or sweep.
- **Escalation:** besides removing the day-7 brand mail, the CERT and DSA texts now name any impersonated brand by its official domain ("Impersonated brand: paypal.com"), instead of only the four brands of the old mailbox map.
- **Automatic switch-off:** after 2 bounces in a row to the entry's current address. It is logged with actor `discovery` (the automation), not `operator`.
- **Brands without a channel:**
  - each campaign page lists its own, with site counts and discovery state;
  - the directory page lists every discovery that found nothing or was rejected, with the reasons and "Search again", but without site counts across campaigns.
- **Public page:** a "Brand owner" row per brand on the reports tab (state only), and one sentence in "What did you type in?" telling visitors that the brand was told.
- **Hardening after the adversarial review:**
  - **Sending:**
    - one lock per brand (`brand-mail:<id>`): a job, a merged campaign's job and the operator's button never compose two mails for the same members;
    - a bounced mail whose resend is queued still counts as reported;
    - before a mail is queued, every link in its body must be one of the campaign's own (site, data destination, indicator endpoint) or ours, and the body stays under 19,000 characters;
    - page quotes and the model-written summary lose their links and control characters, and quotes are cut to 300 characters;
    - at most 15 indicators in the body;
    - `indicators.csv` names only the brand's own sites;
    - reaching the daily cap reports an incident.
  - **Bounces:** only mails whose delivery is settled count, in the order they settled; a final SMTP refusal (`failed`) counts as a bounce; the check also runs before each mail is composed.
  - **Discovery:**
    - the brand's own domains are its official domain and where that domain's root redirects; the official URL's path from the phishing page is never followed, so an open redirect cannot make another domain the brand's;
    - the quote must name the address as a whole (not `anti-phishing@…` for `phishing@…`, and not a footer address next to an unrelated warning);
    - source and landing page must be https;
    - a security.txt counts only by its landed path, and only if no line turns phishing reports away;
    - the model gets only the domain and the cut name, with an untrusted-input instruction;
    - an entry that is switched off is never joined;
    - discovery writes only verified email or form channels on the brand's domains.
  - **Directory:**
    - a group pattern is matched as `^(?:…)$`, so a top-level `|` cannot escape the anchors;
    - patterns matching unrelated probe domains, and nested quantifiers, are refused;
    - domains are stored in ASCII (Punycode), and verdict domains are compared in ASCII too;
    - "Add brand" refuses an existing id, and editing a form entry keeps its `maxUrls`.
  - **Public view:** only mails the mail server settled are shown; queued ones are not yet news.

## Further decisions

- **Backlog:** confirmed. Only campaigns with a site still online or seen in the last 30 days are reported, spread under the daily cap (section 4).
- **Directory:** a database table written by discovery without review, instead of a file in the repository that discovery would push to main. You can review and undo every change on the directory page (section 2).
