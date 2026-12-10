import { describe, expect, test } from "bun:test";

import { resolveAbuseTarget, type ResolverDependencies } from "./";
import { createIanaRegistrarLookup } from "../../network/iana_registrars";
import { domainRegistration } from "../../website/info/domain_registration";
import { parseWhoisRegistrarId, parseWhoisRegistrarName } from "./whois";

const IANA_CSV = [
	`"ID",Registrar Name,Status,RDAP Base URL`,
	`146,"GoDaddy.com, LLC",Accredited,https://rdap.godaddy.com/v1/`,
	`1505,"Gransy, s.r.o.",Accredited,https://rdap.regtons.com/`,
].join("\n");

const NIC_AT_WHOIS = `
domain:            maccy.at
registrar:         Gransy s.r.o. ( https://nic.at/registrar/609 )
registrant:        <data not disclosed>
tech-c:            <data not disclosed>
nserver:           abdullah.ns.cloudflare.com
nserver:           gail.ns.cloudflare.com
changed:           20261013 14:39:02
registered:        20261013 13:24:03
source:            AT-DOM
`;

function noRdapDeps(overrides: Partial<ResolverDependencies> = {}): ResolverDependencies {
	return {
		assertPublicHost: async () => undefined,
		resolveDomainAddresses: async () => [],
		rdapLocator: async () => undefined,
		lookupIanaRegistrar: createIanaRegistrarLookup(async () => IANA_CSV),
		fetch: async () => new Response(null, { status: 404 }),
		port43Query: async () => "",
		...overrides,
	};
}

describe("ccTLD WHOIS fallback and IANA registrar matching", () => {
	test("parses inline and indented WHOIS registrar names and IANA IDs", () => {
		expect(parseWhoisRegistrarName(NIC_AT_WHOIS)).toBe("Gransy s.r.o.");
		expect(parseWhoisRegistrarName("Registrar:\n\tName:\tGransy, s.r.o.\n\tWebsite:\thttps://regtons.com\n")).toBe("Gransy, s.r.o.");
		expect(parseWhoisRegistrarName("Registrar\n  Organization:     Gransy s.r.o.\n  Name:             GRANSY-REG\n")).toBe("Gransy s.r.o.");
		expect(parseWhoisRegistrarName("registrar: <data not disclosed>")).toBeUndefined();
		expect(parseWhoisRegistrarId("Registrar IANA ID: 1505\n")).toBe(1505);
	});

	test("maccy.at: falls back from missing .at RDAP to nic.at WHOIS -> IANA #1505 -> verified registrar mailbox", async () => {
		const whoisQueries: Array<[string, string]> = [];
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "maccy.at", targetType: "domain", observedUrls: ["https://maccy.at/"], allegationCategory: "malware" },
			noRdapDeps({
				port43Query: async (server, query) => {
					whoisQueries.push([server, query]);
					if (server === "whois.iana.org" && query === "at") return "whois:        whois.nic.at\nstatus:       ACTIVE\n";
					if (server === "whois.nic.at" && query === "maccy.at") return NIC_AT_WHOIS;
					return "";
				},
				lookupVerifiedRegistrarMailboxes: async (id) => (id === 1505 ? ["abuse@regtons.com"] : []),
			}),
		);

		expect(whoisQueries).toEqual([
			["whois.iana.org", "at"],
			["whois.nic.at", "maccy.at"],
		]);
		expect(resolved.status).toBe("resolved");
		const registrarRoute = resolved.routes.find((r) => r.verifiedEmail === "abuse@regtons.com");
		expect(registrarRoute).toBeDefined();
		expect(registrarRoute?.routeType).toBe("email");
		expect(registrarRoute?.providerDisplayName).toBe("Gransy, s.r.o.");
		expect(registrarRoute?.resolverProvenance).toMatchObject({
			email: "abuse@regtons.com",
			source: "domain_whois",
			registrarId: 1505,
		});
		expect((resolved.resolverSnapshot.registrar as Record<string, unknown>).id).toBe(1505);
	});

	test("routes a ccTLD domain whose WHOIS registrar matches a form provider to that registrar's form", async () => {
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "fake.at", targetType: "domain", observedUrls: [] },
			noRdapDeps({
				port43Query: async (server, query) => {
					if (server === "whois.iana.org" && query === "at") return "whois: whois.nic.at\n";
					if (server === "whois.nic.at" && query === "fake.at") return "domain: fake.at\nregistrar: GoDaddy.com LLC\n";
					return "";
				},
			}),
		);

		expect(resolved.status).toBe("resolved");
		expect(resolved.routes).toHaveLength(1);
		expect(resolved.routes[0]?.routeType).toBe("provider_submission");
		expect(resolved.routes[0]?.providerRegistryKey).toBe("godaddy");
		expect(resolved.routes[0]?.resolverProvenance).toMatchObject({
			source: "domain_whois",
			registrarId: 146,
			match: "registrar_iana_id",
		});
	});

	test("uses explicit abuse email from ccTLD WHOIS when present", async () => {
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "phish.examplecc", targetType: "domain", observedUrls: [] },
			noRdapDeps({
				port43Query: async (server, query) => {
					if (server === "whois.iana.org" && query === "examplecc") return "whois: whois.nic.examplecc\n";
					if (server === "whois.nic.examplecc" && query === "phish.examplecc") {
						return "Domain Name: phish.examplecc\nRegistrar Abuse Contact Email: abuse@local-registrar.cz\n";
					}
					return "";
				},
			}),
		);

		expect(resolved.status).toBe("resolved");
		expect(resolved.routes[0]?.verifiedEmail).toBe("abuse@local-registrar.cz");
		expect(resolved.routes[0]?.resolverProvenance).toMatchObject({ source: "domain_whois" });
	});

	test("uses registrar's own RDAP when it serves the ccTLD domain", async () => {
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "phish.at", targetType: "domain", observedUrls: [] },
			noRdapDeps({
				port43Query: async (server, query) => {
					if (server === "whois.iana.org" && query === "at") return "whois: whois.nic.at\n";
					if (server === "whois.nic.at" && query === "phish.at") return NIC_AT_WHOIS;
					return "";
				},
				fetch: async (input) => {
					if (String(input) === "https://rdap.regtons.com/domain/phish.at") {
						return new Response(JSON.stringify({
							ldhName: "phish.at",
							entities: [{
								roles: ["registrar"],
								entities: [{
									roles: ["abuse"],
									vcardArray: ["vcard", [["fn", {}, "text", "Gransy Abuse"], ["email", {}, "text", "abuse@regtons.com"]]],
								}],
							}],
						}), { status: 200, headers: { "content-type": "application/rdap+json" } });
					}
					return new Response(null, { status: 404 });
				},
			}),
		);

		expect(resolved.status).toBe("resolved");
		expect(resolved.routes[0]?.verifiedEmail).toBe("abuse@regtons.com");
		expect(resolved.routes[0]?.resolverProvenance).toMatchObject({
			source: "registrar_rdap",
			registrarId: 1505,
		});
	});

	test("uses reviewed ccTLD registry fallback only for matching allegation categories (.ch phishing vs malware)", async () => {
		const deps = noRdapDeps({
			port43Query: async (server, query) => {
				if (server === "whois.iana.org" && query === "ch") return "whois: whois.nic.ch\n";
				if (server === "whois.nic.ch") return "domain: example.ch\nregistrar: Local Swiss Registrar AG\n";
				return "";
			},
		});

		const phishing = await resolveAbuseTarget(
			{ normalizedTarget: "scam.ch", targetType: "domain", observedUrls: [], allegationCategory: "phishing" },
			deps,
		);
		expect(phishing.status).toBe("resolved");
		expect(phishing.routes[0]?.verifiedEmail).toBe("reports@antiphishing.ch");
		expect(phishing.routes[0]?.resolverProvenance).toMatchObject({ source: "cctld_registry" });

		const malware = await resolveAbuseTarget(
			{ normalizedTarget: "scam.ch", targetType: "domain", observedUrls: [], allegationCategory: "malware" },
			deps,
		);
		expect(malware.status).toBe("no_route");
		expect(malware.routes[0]?.routeType).toBe("manual_unroutable");
	});

	test("returns no_route for .at with an unaccredited local registrar (does not route to nic.at)", async () => {
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "local.at", targetType: "domain", observedUrls: [], allegationCategory: "phishing" },
			noRdapDeps({
				port43Query: async (server, query) => {
					if (server === "whois.iana.org" && query === "at") return "whois: whois.nic.at\n";
					if (server === "whois.nic.at") return "domain: local.at\nregistrar: Local Austrian Host GmbH\n";
					return "";
				},
			}),
		);

		expect(resolved.status).toBe("no_route");
		expect(resolved.routes[0]?.routeType).toBe("manual_unroutable");
	});

	test("marks transient IANA WHOIS referral failures as failed with lookupFailures for retry", async () => {
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "maccy.at", targetType: "domain", observedUrls: [] },
			noRdapDeps({
				port43Attempts: 1,
				port43Query: async () => {
					throw new Error("ETIMEDOUT");
				},
			}),
		);

		expect(resolved.status).toBe("failed");
		expect(resolved.lookupFailures?.[0]).toContain("IANA WHOIS referral");
	});

	test("does not trigger IANA WHOIS referral when an RDAP-enabled TLD answers 404", async () => {
		let whoisCalled = false;
		const resolved = await resolveAbuseTarget(
			{ normalizedTarget: "missing.example", targetType: "domain", observedUrls: [] },
			noRdapDeps({
				rdapLocator: async (_obj, value) => `https://rdap.test/domain/${value}`,
				port43Query: async () => {
					whoisCalled = true;
					return "";
				},
			}),
		);

		expect(whoisCalled).toBe(false);
		expect(resolved.status).toBe("no_route");
	});

	test("domainRegistration parses nic.at WHOIS dates, registrar, and nserver lines", async () => {
		const reg = await domainRegistration("maccy.at", noRdapDeps({
			port43Query: async (server, query) => {
				if (server === "whois.iana.org" && query === "at") return "whois: whois.nic.at\n";
				if (server === "whois.nic.at" && query === "maccy.at") return NIC_AT_WHOIS;
				return "";
			},
		}));

		expect(reg).toEqual({
			domain: "maccy.at",
			registrar: "Gransy s.r.o.",
			brandProtectionRegistrar: false,
			registered: "2026-10-13",
			nameservers: ["abdullah.ns.cloudflare.com", "gail.ns.cloudflare.com"],
		});
	});
});
