import { originHostSnapshotSchema, type OriginHostSnapshot } from "./snapshot";

export const testCertificate = (names: string[], fingerprint256: string) => ({
	names,
	notBefore: "2026-10-28T18:18:00.000Z",
	notAfter: "2027-01-26T18:18:00.000Z",
	issuer: "C=US, O=Let's Encrypt, CN=E7",
	fingerprint256,
});

/** A valid origin-host snapshot of a Cloudflare disclosure for login.example.com, with `overrides` applied. */
export function testOriginSnapshot(overrides: Partial<OriginHostSnapshot> = {}): OriginHostSnapshot {
	return originHostSnapshotSchema.parse({
		kind: "cloudflare_origin_host",
		version: 3,
		recipient: "abuse@host.example.com",
		providerLabel: "Example Hosting",
		originalDomain: "login.example.com",
		sourceMessageId: "1",
		observedAt: "2026-10-30T22:00:00.000Z",
		networks: [{ asn: 64500, holder: "EXAMPLE", prefixes: ["8.8.8.0/24"], discoverySources: ["registry_name_search"] }],
		scan: { addressesScanned: 256, totalAddresses: 256, truncated: false, selectedPrefixes: [{ asn: 64500, prefix: "8.8.8.0/24" }], completedAt: "2026-10-30T22:49:00.000Z" },
		servers: [],
		dnsHistory: { hosts: ["login.example.com", "example.com", "www.example.com"], sources: ["virustotal"], recordsFound: 2 },
		historicalResolutions: [],
		kit: { abuse: "credential_theft", collects: ["sign-in email or phone", "password"], exfiltrationProbed: true, exfiltrationTargets: [] },
		fingerprints: [],
		siblingCandidateCount: 0,
		siblings: [],
		errors: [],
		...overrides,
	});
}
