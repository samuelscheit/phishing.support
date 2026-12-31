# CleanDNS abuse form (Name.com, Tonic, Porkbun)

Researched 2026-12-06 with a remote Browser Fabric Chrome (`fabric up --remote --fresh`) and the form's bundle `https://abuse.cleandns.space/assets/index-CZ3IKBgy.js`. Nothing was filed: every API call below was made except `abuseForm_createClientAbuseReport`. One 68-byte probe PNG was uploaded to the evidence bucket to prove the upload path.

## What changed

Until early December 2026 `www.name.com/abuse` rendered Name.com's own Zendesk form (`/ajax/zendeskticket/create/`, CSRF handshake, Turnstile, `verify_recaptcha`). The page now only embeds an iframe, `https://abuse.cleandns.space/namecom`: CleanDNS's hosted abuse form, which other registrars (Porkbun, Sav, Unstoppable Domains, Donuts, Nominet, …) use too. In production on 2026-12-04 the old CSRF handshake answered HTTP 204, and from 2026-12-05 the old preflight never found `form:has(textarea)` (GitHub issue #14).

- `www.name.com` is behind a Cloudflare managed challenge (a local CDP Chrome loops on it, the remote Fabric Chrome passes). `abuse.cleandns.space` has no challenge, so the route opens CleanDNS's page directly.
- The page is a React app. It renders `input[name=email]` once the client configuration loaded and its anonymous session exists. Routes: `/namecom/phishing` ("Email or website requesting personal information") and `/namecom/malware` ("Virus or malicious software"). Name.com's configuration shows only the Inappropriate Content, Malware, Phishing and Spam categories.
- Phishing fields: email, Offending URL (one), Date of Abuse, Description (>10 chars), **Brand or Company Being Imitated** (required), optional email headers and body, **evidence** (required, files up to 32 MiB). Malware: the same, without a brand; optional filename, malware name, MD5 and SHA1.

## Protocol (what the bundle does on Submit)

All calls go to `https://dal-api.cleandns.space` with `credentials: include`. Bodies are MongoDB Extended JSON (relaxed): `{"$oid": hex}`, `{"$date": ISO}`.

1. `POST /session/create` with `Authorization: Anonymous` returns `{identity: {stitch_id: "anonymous-<24 hex>"}}` and sets the session cookie. The stitch id is the report's `realmId`.
2. The client chooses the report's `_id` (`new ObjectId()`). It is the report ID that "Check Report Status" takes (with the reporter email, via `abuseForm_getTicketStatus`).
3. For each file: `POST /dal/functions/abuseForm_getSignedUrl {key: "evidence/<host>-<_id>-<i>.<ext>", bucket: "abuse-snapshots"}` returns a JSON string: an S3-style v4 URL on `abuse-snapshots.storage.googleapis.com`, `X-Amz-SignedHeaders=host`, valid 900 s. Then `PUT` the file there. GCS answers CORS with `Access-Control-Allow-Origin: *`, so the PUT must go without credentials. The evidence is referenced as `https://storage.googleapis.com/abuse-snapshots/<key>` (publicly readable).
4. The reporter's IP comes from `GET https://api.ipify.org`, or "0.0.0.0" when that fails.
5. A token from `grecaptcha.enterprise.execute("6Lcl2cAbAAAAAKwwFmX9syDSQmvtWVYdnNTzVjuF", {action: "submit_report"})`: invisible reCAPTCHA Enterprise, which exists only in the page's own JS world.
6. `POST /dal/functions/abuseForm_createClientAbuseReport {reportData}` answers `{okay, error}`. On okay the UI shows "Retain this report ID for your records: <_id>". `reportData` is `{_id, ts, realmId, token: "n/a", client: {code: "namecom", name: "Name.com"}, abuse: {ongoing: true, class: "Content", type: "Phishing" | "Malware", date, description, target: <brand>}, reporter: {email, name, phone, ip}, actors: [{domain: <registrable domain>, url, tld: <domain without its first label>}], version: 2, source: <page URL>, submit: true, evidence: [urls], autoEscalate: false, success: false, captcha}`.

Client-side checks the bundle makes (so the server may reject what fails them): a valid email, a URL whose host has a listed public suffix, a date not in the future, a description longer than 10 characters, a phishing brand of at least 2 characters, and at least one evidence file. On file selection it also runs `abuseForm_checkImage`, an adult-content classifier; we skip it, because our screenshots are phishing pages.

## Implementation

`src/lib/abuse/providers/kit/cleandns.ts` implements this protocol for any CleanDNS client: steps 1–5 in the preflight, step 6 as the one irreversible call. `kit/cleandns_provider.ts` is the provider around it: the draft (it takes the brand from the analysis or from the brand site's name, `impersonatedBrand`, and requires a screenshot; "Date of Abuse" is the time our report took the target in), the filing and the replies. A client is a definition of a few lines:

| Provider | Mailbox it replaces | Path on the provider's page | `client.code`, `client.name` | Read |
| --- | --- | --- | --- | --- |
| `name_com` | abuse@name.com | `namecom` | `namecom`, Name.com | 2026-12-06 |
| `tonic` (.to registry) | hostmaster@tonic.to | `inco` | `internetnamingcompany`, Internet Naming Co | 2026-12-31 |
| `porkbun` | abuse@porkbun.com | `porkbun` | `porkbun`, Porkbun | 2026-12-31 |

The report names the configuration's `code`, not the path of the embedding page (`client: {code: I.client}` in the bundle, where `I.client` is the loaded configuration's code). To add a client, open its abuse page, take the path of the iframe, and read the configuration: `POST /session/create` as above, then `POST /dal/functions/abuseForm_getClientConfig {client: "<path>"}`, which files nothing. Check `code`, `name`, and that `abuseTypes` adds no field to phishing or malware.

Unknown: the format of CleanDNS's or its clients' follow-up mail. Inbound mail from the provider and `cleandns.com` is matched by our reference or a 24-hex report ID.
