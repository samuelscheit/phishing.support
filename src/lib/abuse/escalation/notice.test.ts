import { describe, expect, test } from "bun:test";

import { certDraft, dsaNoticeDraft, followUpNotice, icannComplaintText, plannedFacts, type EscalationFacts } from "./notice";

const VERIFICATION = {
	url: "https://macfilemegaz.com/",
	checkedAt: "2026-12-02T16:00:00.000Z",
	state: "online" as const,
	detail: null,
	verdict: "served" as const,
	tier: "fetch" as const,
	matches: [{ kind: "page_body" as const, url: "https://macfilemegaz.com/", sha256: "a".repeat(64) }],
};

describe("redirector and doorway escalation notices", () => {
	test("names doorway/redirector role and cites mitigated destination plus rotated hosts across notices", () => {
		const facts: EscalationFacts = {
			...plannedFacts({
				domain: "macfilemegaz.com",
				url: "https://macfilemegaz.com/",
				allegation: "malware",
				reportedAt: new Date("2026-11-30T23:13:00.000Z"),
				caseUrl: "https://phishing.support/submissions/385908436119851012",
				brandUrl: "https://github.com/",
				redirector: {
					role: "doorway",
					destinationUrl: "https://macorax.com/",
					destinationTakenDown: { state: "blocked behind CDN warning", checkedAt: "2026-12-02T15:00:43.000Z" },
					rotatedDestinations: [{ host: "macos-app.org", caseUrl: "https://phishing.support/submissions/386000000000000001" }],
				},
			}),
			verification: VERIFICATION,
		};

		const followUp = followUpNotice({ greeting: "Hello Cloudflare Abuse,", facts, reference: "CF-123" });
		expect(followUp).toContain("malware distribution doorway at https://macfilemegaz.com/");
		expect(followUp).toContain("Confirmed destination https://macorax.com/ was already mitigated (blocked behind CDN warning");
		expect(followUp).toContain("Active rotation observed: this doorway now forwards visitors to replacement host(s): macos-app.org (https://phishing.support/submissions/386000000000000001).");

		const unacted = [{ role: "registrar", name: "Cloudflare, Inc.", email: "registrar-abuse@cloudflare.com", reportedAt: facts.reportedAt, reference: "CF-123", answer: "no_threat" as const }];
		const cert = certDraft({ cert: { name: "CERT-Bund", email: "cert@example", source: "https://cert.example" }, country: "DE", facts, unacted });
		expect(cert.subject).toContain("malware distribution doorway");
		expect(cert.body).toContain("macos-app.org");

		const dsa = dsaNoticeDraft({ host: unacted[0]!, facts });
		expect(dsa.subject).toContain("malware distribution doorway");
		expect(dsa.body).toContain("Confirmed destination https://macorax.com/ was already mitigated");
		expect(dsa.body).toContain("macos-app.org");

		const icann = icannComplaintText({ registrar: unacted[0]!, facts });
		expect(icann).toContain("as a malware distribution doorway");
		expect(icann).toContain("Confirmed destination https://macorax.com/ was already mitigated");
		expect(icann).toContain("macos-app.org");
	});
});
