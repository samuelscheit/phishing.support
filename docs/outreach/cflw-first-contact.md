# Draft: first contact to CFLW (not sent)

Status: draft for operator review, 2026-12-06. Do not send before approval.

- **To:** info@cflw.com (the only address on https://cflw.com/contact)
- **From:** support@phishing.support
- **Subject:** Phishing detections on shared-certificate platforms (onrender.com, trycloudflare.com, …): free MISP feed

---

Hello CFLW team,

We run phishing.support, a free, non-commercial service that confirms reported phishing sites and has them taken down. Each site is visited the way a victim would go through it, but only synthetic values are entered. We record where those values are sent, such as Telegram bots, Discord webhooks or collector hosts. The site is then reported to its host, registrar, CDN and Netcraft.

We are writing because our detections fall into the blind spot of Certificate Transparency monitoring, the approach behind BigPhish. Since mid-November 2026 we have confirmed 549 phishing sites, grouped into 175 campaigns. 103 of them (19%) ran on platforms that serve every tenant under a shared wildcard certificate, so no new certificate is ever logged for them:

- trycloudflare.com: 64
- onrender.com: 28
- vercel.app: 3
- pages.dev: 3
- github.io: 2
- workers.dev: 1
- weebly.com: 1
- blogspot.com: 1

Every site belongs to a campaign. Sites are linked by kit file hashes (SHA-256 of kit-specific scripts and page structures), shared exfiltration backends and payment receivers.

We publish this as a free MISP feed, one event per campaign (TLP:CLEAR):

- MISP feed: https://phishing.support/feeds/misp/manifest.json
- CSV: https://phishing.support/feeds/phishing.csv
- Campaign pages with evidence (screenshots, MHTML captures, RFC 3161-timestamped manifests): https://phishing.support/campaigns/<id>

The feed carries URLs, attacker-registered domains, origin IPs, kit hashes, Telegram bot IDs and Discord webhook IDs. It leaves out bot tokens, chat IDs and bank account numbers, which we share only with CERTs and law enforcement.

Would it be useful for your Web Abuse Monitor or for the counter-phishing initiative you presented at CFLW Live 2026 to ingest this feed? If another format or a push channel suits you better, or if you can share back infrastructure links you find from our sites, we would be glad to set that up.

Kind regards,

Phishing Support
support@phishing.support
https://phishing.support
