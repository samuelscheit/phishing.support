import { describe, expect, test } from "bun:test";

import type { ProviderSubmissionProvider } from "./submission_contracts";
import { createProviderSubmissionRegistry } from "./submission_registry";
import { hashStableJson } from "../../util/hash";

function testProvider(
	key: string,
	exactMailboxes: readonly string[],
	supplemental = false,
	supplementalTargets: ProviderSubmissionProvider["definition"]["supplementalTargets"] = supplemental ? [{ targetType: "domain" }] : undefined,
): ProviderSubmissionProvider {
	const definitionWithoutHash = { key, displayName: key, version: "test", exactMailboxes, supplemental, supplementalTargets };
	return {
		definition: { ...definitionWithoutHash, contentHash: hashStableJson(definitionWithoutHash) },
		prepareSubmission: async () => ({ outcome: "ready", payload: {} }),
		verifyDraft: async () => undefined,
		submit: async () => ({ submittedTargets: ["example.com"] }),
	};
}

describe("provider submission registry", () => {
	test("indexes only exact canonical mailboxes", () => {
		const cloudflare = testProvider("cloudflare", ["Abuse@Cloudflare.EXAMPLE"]);
		const tencent = testProvider("tencent", ["abuse@tencent.example"]);
		const registry = createProviderSubmissionRegistry([cloudflare, tencent]);

		expect(registry.get("cloudflare")).toBe(cloudflare);
		expect(registry.getForMailbox(" abuse@cloudflare.example ")).toBe(cloudflare);
		expect(registry.getForMailbox("abuse@tencent.example")).toBe(tencent);
		expect(registry.getForMailbox("abuse@sub.cloudflare.example")).toBeUndefined();
		expect(registry.getForMailbox("not-abuse@cloudflare.example")).toBeUndefined();
		expect(registry.getForMailbox("not a mailbox")).toBeUndefined();
		expect(registry.getForMailbox(undefined)).toBeUndefined();
	});

	test("lists every supplemental provider, including one also selected by mailbox", () => {
		const selected = testProvider("selected", ["abuse@selected.example"]);
		const supplementalOnly = testProvider("supplemental-only", [], true);
		const selectedAndSupplemental = testProvider("selected-and-supplemental", ["abuse@both.example"], true);
		const registry = createProviderSubmissionRegistry([selected, supplementalOnly, selectedAndSupplemental]);

		expect(registry.list()).toEqual([selected, supplementalOnly, selectedAndSupplemental]);
		expect(registry.listSupplemental()).toEqual([supplementalOnly, selectedAndSupplemental]);
		expect(registry.getForMailbox("abuse@both.example")).toBe(selectedAndSupplemental);
		expect(registry.listSupplementalForTarget({ targetType: "domain", observedUrls: ["https://example.com/"] })).toEqual([supplementalOnly, selectedAndSupplemental]);
	});

	test("rejects duplicate provider keys", () => {
		expect(() => createProviderSubmissionRegistry([
			testProvider("same", ["first@example.com"]),
			testProvider("same", ["second@example.com"]),
		])).toThrow("Duplicate provider submission key same");
	});

	test("rejects duplicate canonical mailbox ownership", () => {
		expect(() => createProviderSubmissionRegistry([
			testProvider("first", ["ABUSE@example.com"]),
			testProvider("second", [" abuse@EXAMPLE.com "]),
		])).toThrow("Exact mailbox abuse@example.com is registered by both first and second");
	});

	test("rejects malformed plain mailbox definitions", () => {
		expect(() => createProviderSubmissionRegistry([
			testProvider("invalid", ["Provider <abuse@example.com>"]),
		])).toThrow("Invalid exact mailbox for provider submission invalid");
	});

	test("requires contact-selected providers to declare a mailbox but permits supplemental-only providers", () => {
		expect(() => createProviderSubmissionRegistry([
			testProvider("contact-only", []),
		])).toThrow("Provider submission contact-only must declare an exact mailbox, a registrar ID, or be supplemental");

		const supplementalOnly = testProvider("supplemental-only", [], true);
		const registry = createProviderSubmissionRegistry([supplementalOnly]);
		expect(registry.listSupplemental()).toEqual([supplementalOnly]);
	});

	test("uses provider-owned supplemental target rules without a provider-name branch", () => {
		const domainWithUrl = testProvider("domain-url", [], true, [{ targetType: "domain", requiresObservedUrl: true }]);
		const ip = testProvider("ip", [], true, [{ targetType: "ip" }]);
		const registry = createProviderSubmissionRegistry([domainWithUrl, ip]);

		expect(registry.listSupplementalForTarget({ targetType: "domain", observedUrls: [] })).toEqual([]);
		expect(registry.listSupplementalForTarget({ targetType: "domain", observedUrls: ["https://example.com/"] })).toEqual([domainWithUrl]);
		expect(registry.listSupplementalForTarget({ targetType: "ip", observedUrls: [] })).toEqual([ip]);
	});

	test("a supplemental rule can require an observed URL of one service", () => {
		const webhooks = testProvider("webhooks", [], true, [{ targetType: "service_account", observedUrlPattern: "^https://hooks\\.example/" }]);
		const registry = createProviderSubmissionRegistry([webhooks]);
		expect(registry.listSupplementalForTarget({ targetType: "service_account", observedUrls: ["https://hooks.example/1/token"] })).toEqual([webhooks]);
		expect(registry.listSupplementalForTarget({ targetType: "service_account", observedUrls: ["https://api.telegram.org/botX/sendMessage"] })).toEqual([]);
		expect(() => createProviderSubmissionRegistry([testProvider("broken", [], true, [{ targetType: "service_account", observedUrlPattern: "(" }])])).toThrow();
	});

	test("a provider that cannot file now is skipped by mailbox, registrar and supplemental resolution, asked each time, and still found by key", () => {
		let configured = false;
		let asked = 0;
		const available = () => { asked += 1; return configured; };
		const { contentHash: _hash, ...unhashed } = { ...testProvider("needs-config", ["abuse@needs-config.example"]).definition, registrarIds: [4242] };
		const needsConfig: ProviderSubmissionProvider = { ...testProvider("needs-config", []), definition: { ...unhashed, contentHash: hashStableJson(unhashed) }, available };
		const supplemental: ProviderSubmissionProvider = { ...testProvider("supplemental-needs-config", [], true), available };
		const always = testProvider("always", ["abuse@always.example"]);
		const registry = createProviderSubmissionRegistry([needsConfig, supplemental, always]);
		const target = { targetType: "domain" as const, observedUrls: ["https://example.com/"] };

		expect(registry.getForMailbox("abuse@needs-config.example")).toBeUndefined();
		expect(registry.getForRegistrarId(4242)).toBeUndefined();
		expect(registry.listSupplementalForTarget(target)).toEqual([]);
		// A pinned route still runs on it, and a provider without the hook is always available.
		expect(registry.get("needs-config")).toBe(needsConfig);
		expect(registry.list()).toEqual([needsConfig, supplemental, always]);
		expect(registry.getForMailbox("abuse@always.example")).toBe(always);
		expect(asked).toBe(3);

		// Read at resolution time, not at composition: configuring it later is enough.
		configured = true;
		expect(registry.getForMailbox("ABUSE@needs-config.example")).toBe(needsConfig);
		expect(registry.getForRegistrarId(4242)).toBe(needsConfig);
		expect(registry.listSupplementalForTarget(target)).toEqual([supplemental]);
		// An unknown mailbox or ID never asks.
		const before = asked;
		expect(registry.getForMailbox("abuse@other.example")).toBeUndefined();
		expect(registry.getForRegistrarId(1)).toBeUndefined();
		expect(asked).toBe(before);
	});

	test("skips supplemental providers for .onion targets and .onion-only observed URLs", () => {
		const domainWithUrl = testProvider("domain-url", [], true, [{ targetType: "domain", requiresObservedUrl: true }]);
		const email = testProvider("email-feed", [], true, [{ targetType: "email" }]);
		const registry = createProviderSubmissionRegistry([domainWithUrl, email]);
		const onion = "kjdqwdigao4ftd6c27fyxfzylm6xabfdxmp7sjp55w5bhrrvxl3dhjad.onion";

		expect(registry.listSupplementalForTarget({ targetType: "domain", normalizedTarget: onion, observedUrls: [`http://${onion}/login`] })).toEqual([]);
		expect(registry.listSupplementalForTarget({ targetType: "domain", normalizedTarget: `sub.${onion}.`, observedUrls: [`http://sub.${onion}/login`] })).toEqual([]);
		expect(registry.listSupplementalForTarget({ targetType: "domain", normalizedTarget: onion.toUpperCase(), observedUrls: [`http://${onion}/`] })).toEqual([]);
		expect(registry.listSupplementalForTarget({ targetType: "domain", observedUrls: [`http://${onion}/login`] })).toEqual([]);
		// Clearnet domains containing "onion" and email targets remain eligible.
		expect(registry.listSupplementalForTarget({ targetType: "domain", normalizedTarget: "onion.example.com", observedUrls: ["https://onion.example.com/login"] })).toEqual([domainWithUrl]);
		expect(registry.listSupplementalForTarget({ targetType: "email", normalizedTarget: "phishing-email", observedUrls: [] })).toEqual([email]);
	});

	test("skips a mailbox or registrar provider when the report allegation category is unsupported", () => {
		const { contentHash: _hash, ...unhashed } = { ...testProvider("phish-only", ["abuse@phish-only.example"]).definition, registrarIds: [9999] };
		const phishOnly: ProviderSubmissionProvider = {
			...testProvider("phish-only", []),
			definition: { ...unhashed, contentHash: hashStableJson(unhashed) },
			allegationCategories: ["phishing", "malware"],
		};
		const registry = createProviderSubmissionRegistry([phishOnly]);

		expect(registry.getForMailbox("abuse@phish-only.example", "phishing")).toBe(phishOnly);
		expect(registry.getForMailbox("abuse@phish-only.example", "malware")).toBe(phishOnly);
		expect(registry.getForMailbox("abuse@phish-only.example", "impersonation")).toBeUndefined();
		expect(registry.getForMailbox("abuse@phish-only.example")).toBe(phishOnly);
		expect(registry.getForRegistrarId(9999, "phishing")).toBe(phishOnly);
		expect(registry.getForRegistrarId(9999, "impersonation")).toBeUndefined();
	});

	test("rejects a supplemental provider without explicit target eligibility", () => {
		expect(() => createProviderSubmissionRegistry([
			testProvider("missing-rules", [], true, []),
		])).toThrow("Supplemental provider submission missing-rules must declare at least one target rule");
	});

	test("rejects a definition whose reviewed content does not match its pin", () => {
		const provider = testProvider("tampered", ["abuse@tampered.example"]);
		const tamperedProvider: ProviderSubmissionProvider = {
			...provider,
			definition: { ...provider.definition, contentHash: "not-a-valid-hash" },
		};
		expect(() => createProviderSubmissionRegistry([tamperedProvider])).toThrow("Provider submission tampered has an invalid content hash");
	});
});
