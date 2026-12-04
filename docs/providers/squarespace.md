# Squarespace Abuse Portal

## Channel

- **Abuse guide:** `https://support.squarespace.com/hc/articles/11580957865869`
- **Phishing & pharming form:** `https://support.squarespace.com/hc/en-us/requests/new?ticket_form_id=23532118441357`
- **Malware form:** `https://support.squarespace.com/hc/en-us/requests/new?ticket_form_id=23533543321357`
- **Registrars covered:**
  - `895` — Squarespace Domains II LLC (includes domains migrated from Google Domains)
  - `3827` — Squarespace Domains LLC
- **Unmonitored / auto-reply mailboxes routed to this portal:**
  - `abuse-complaints@squarespace.com` (registrar RDAP/WHOIS)
  - `abuse-network@squarespace.com` (ARIN hosting IP RDAP `ABUSE5803-ARIN`)
  - `abuse@squarespace.com` (general abuse mailbox; replies with an automated Zendesk notice pointing to the Reporting Abuse guide)

## Access (login / captcha)

- Both forms are anonymous Zendesk Help Center React forms (`window.newRequestForm`) fronted by Cloudflare managed challenge (`cf-mitigated: challenge` on plain HTTP).
- No CAPTCHA widget or email OTP is rendered on the form itself once Cloudflare's challenge passes in Browser Fabric Chrome.
- Two separate anonymous CSRF endpoints are used by Zendesk's Help Center theme:
  1. `GET /api/v2/users/me.json` → `user.authenticity_token` (passed as `X-CSRF-Token` on `POST /api/v2/uploads.json`).
  2. `GET /api/v2/help_center/sessions.json` → `current_session.csrf_token` (passed as `authenticity_token` in `POST /hc/en-us/requests`).

## Attachments

- Both forms include a required checkbox (`request[custom_fields][25191291182349]`, *"Acknowledgement of visual evidence"*) stating that a screenshot of the abusive page must be attached or Squarespace cannot act on the report.
- Drafts without an intact screenshot artifact settle before preflight as `insufficient_evidence` (`squarespace_requires_a_screenshot`).
- During preflight, raw image bytes (`image/png`, `image/jpeg`, `image/gif`, ≤ 20 MB) are uploaded to:
  - `POST https://support.squarespace.com/api/v2/uploads.json?filename=<filename>&locale=en-us`
  - Headers: `Content-Type: <mimeType>`, `X-CSRF-Token: <user.authenticity_token>`
  - Response: `{ upload: { token, attachment: { file_name, content_url } } }`
- The returned descriptor is posted in `request[attachments][]` as `JSON.stringify({ id: token, file_name, url: content_url })`.

## Fields

Form: `<form class="request-form" method="POST" action="/hc/en-us/requests" accept-charset="UTF-8">`

| name | type | required | forms | notes |
|---|---|---|---|---|
| `authenticity_token` | hidden | yes | both | `current_session.csrf_token` from `/api/v2/help_center/sessions.json` |
| `request[ticket_form_id]` | hidden | yes | both | `23532118441357` (phishing) or `23533543321357` (malware) |
| `request[anonymous_requester_email]` | email | yes | both | Service reporter mailbox |
| `request[custom_fields][23533822507149]` | text | yes | malware | "Sender's email address(es)" — required even for web malware; sent as `N/A` |
| `request[custom_fields][30507547584653]` | regexp | yes | both | "Offending domain name(s)" (`Format: http(s)://example.com`); rejects bare hosts without scheme, accepts full URLs with paths |
| `request[custom_fields][23533019222541]` | text | no | phishing | "Name of company or organization being impersonated" |
| `request[subject]` | text | yes | both | Concise subject including target host and `[PS-...-R...]` reference |
| `request[description]` | textarea | yes | both | Leading `Reference: PS-...-R...`, reported URLs, narrative, hosting line, case page URL |
| `request[description_mimetype]` | hidden | yes | both | `text/plain` |
| `request[custom_fields][25191291182349]` | hidden + checkbox | yes | both | "Acknowledgement of visual evidence"; sent as `off` followed by `on` |
| `request[custom_fields][21360278487053]` | hidden | no | both | Locale tag (`la-en`) |
| `request[attachments][]` | hidden | yes (policy) | both | `JSON.stringify({ id, file_name, url })` from `/api/v2/uploads.json` |

## Response & Replies

- **Validation failure:** HTTP `200` staying on `/hc/en-us/requests` with `window.newRequestForm` containing field/form errors → classified as `ProviderSubmissionRejectedError`.
- **Success:** HTTP `302` redirect followed to `/hc/en-us` (or `/hc/en-us/requests/<id>` when a ticket URL is shown) without `window.newRequestForm`.
- **Inbound mail:** Replies from `squarespace.com` are matched via our `PS-...-R...` tracking reference (quoted in both subject and body) or Zendesk `Request #<id>` / `Ticket #<id>`.
