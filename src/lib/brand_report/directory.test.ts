import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../db/test_helpers";
import { BrandDirectoryError, brandOwnerInput, listBrandOwnerChanges, loadDirectory, saveBrandOwner, setBrandOwnerEnabled, type BrandOwnerInput } from "./directory";

useTemporaryDatabase();

const entry = (overrides: Partial<BrandOwnerInput> = {}): BrandOwnerInput => ({
	id: "example-bank",
	name: "Example Bank",
	domains: ["example-bank.de"],
	channel: { kind: "email", address: "phishing@example-bank.de" },
	confidence: "verified",
	source: "https://www.example-bank.de/sicherheit",
	quote: "Leiten Sie verdächtige Nachrichten an phishing@example-bank.de weiter.",
	checkedAt: new Date("2026-12-06T00:00:00Z"),
	...overrides,
});

describe("seeded directory", () => {
	test("every entry researched by hand passes the schema, has its change, and owns its domains alone", async () => {
		const directory = await loadDirectory();
		expect(directory.owners.map((owner) => owner.id)).toEqual([
			"amazon", "apple", "commerzbank", "deutsche-bank", "dhl", "dkb", "ing-de", "meta", "microsoft", "n26", "netflix", "paypal", "postbank", "sparkassen", "telekom", "volksbanken",
		]);
		for (const owner of directory.owners) {
			expect(brandOwnerInput.safeParse(owner).success).toBe(true);
			expect(owner.addedBy).toBe("migration");
			expect(owner.enabled).toBe(true);
			expect(owner.domains.length).toBeGreaterThan(0);
		}
		const domains = directory.owners.flatMap((owner) => owner.domains);
		expect(new Set(domains).size).toBe(domains.length);
		const changes = await listBrandOwnerChanges();
		expect(changes.map((change) => change.ownerId).sort()).toEqual(directory.owners.map((owner) => owner.id).sort());
		expect(changes.every((change) => change.actor === "migration" && change.before === null)).toBe(true);
	});

	test("a brand domain matches its entry; a group's member domain matches the group's pattern only when anchored", async () => {
		const directory = await loadDirectory();
		expect(directory.lookup("paypal.de")).toMatchObject({ owner: { id: "paypal" }, via: "domain" });
		expect(directory.lookup("sparkasse.de")).toMatchObject({ owner: { id: "sparkassen" }, via: "domain" });
		expect(directory.lookup("sparkasse-hannover.de")).toMatchObject({ owner: { id: "sparkassen" }, via: "pattern" });
		expect(directory.lookup("ksk-koeln.de")).toMatchObject({ owner: { id: "sparkassen" }, via: "pattern" });
		expect(directory.lookup("vrbank-ffb.de")).toMatchObject({ owner: { id: "volksbanken" }, via: "pattern" });
		for (const domain of ["sparkasse-login.top", "my-sparkasse-hannover.de", "sparkasse-hannover.de.evil.com", "unknown-brand.com"]) {
			expect(directory.lookup(domain)).toBeUndefined();
		}
	});
});

describe("saveBrandOwner", () => {
	test("creates an entry with its domains and logs the change; an unchanged save logs nothing", async () => {
		const saved = await saveBrandOwner(entry(), "operator", "added by hand");
		expect(saved).toMatchObject({ id: "example-bank", domains: ["example-bank.de"], addedBy: "operator", enabled: true });
		expect((await loadDirectory()).lookup("example-bank.de")?.owner.id).toBe("example-bank");
		await saveBrandOwner(entry(), "operator", "saved again");
		const changes = await listBrandOwnerChanges("example-bank");
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({ actor: "operator", reason: "added by hand", before: null });
	});

	test("an edit replaces the domains and logs before and after; the first author stays", async () => {
		await saveBrandOwner(entry(), "discovery", "discovered");
		const edited = await saveBrandOwner(entry({ domains: ["example-bank.de", "example-bank.com"], channel: { kind: "email", address: "betrug@example-bank.de" } }), "operator", "edited");
		expect(edited.domains).toEqual(["example-bank.com", "example-bank.de"]);
		expect(edited.addedBy).toBe("discovery");
		const [, change] = await listBrandOwnerChanges("example-bank");
		expect(change).toMatchObject({ actor: "operator", reason: "edited" });
		expect(change!.before).toMatchObject({ domains: ["example-bank.de"], channel: { address: "phishing@example-bank.de" } });
		expect(change!.after).toMatchObject({ domains: ["example-bank.com", "example-bank.de"], channel: { address: "betrug@example-bank.de" } });
	});

	test("refuses, and writes nothing for, a bad entry, a loose or broken pattern, a taken domain and a subdomain", async () => {
		const refused: Array<[Partial<BrandOwnerInput>, string]> = [
			[{ id: "Bad Id" }, "id"],
			[{ domains: [] }, "domains"],
			[{ domains: ["www.example-bank.de"] }, "registrable domain"],
			[{ domainPattern: "sparkasse" }, "must start with ^"],
			[{ domainPattern: "^(sparkasse$" }, "does not compile"],
			[{ domains: ["paypal.com"] }, "paypal.com belongs to paypal"],
			[{ source: "http://www.example-bank.de/" }, "source"],
			[{ channel: { kind: "email", address: "not an address" } }, "channel"],
			[{ quote: "" }, "quote"],
		];
		for (const [overrides, message] of refused) {
			await expect(saveBrandOwner(entry(overrides), "operator", "x")).rejects.toThrow(message);
		}
		expect((await loadDirectory()).byId("example-bank")).toBeUndefined();
		expect(await listBrandOwnerChanges("example-bank")).toEqual([]);
	});

	test("discovery may only write a mailbox and a source on the brand's own domains, and never a pattern", async () => {
		await expect(saveBrandOwner(entry({ channel: { kind: "email", address: "phishing@verbraucherzentrale.nrw" } }), "discovery", "x")).rejects.toThrow("not on the brand's own domains");
		await expect(saveBrandOwner(entry({ source: "https://www.ratgeber-blog.de/example-bank" }), "discovery", "x")).rejects.toThrow("source");
		await expect(saveBrandOwner(entry({ domainPattern: "^example-bank-[a-z]+\\.de$" }), "discovery", "x")).rejects.toThrow("pattern");
		// The operator may record a group mailbox on another domain, as warnung@sparkasse.de for every Sparkasse.
		const operator = await saveBrandOwner(entry({ channel: { kind: "email", address: "warnung@sparkasse-gruppe.de" } }), "operator", "group mailbox");
		expect(operator.channel).toEqual({ kind: "email", address: "warnung@sparkasse-gruppe.de" });
	});

	test("a group pattern is anchored as a whole, and one that is too broad or backtracks is refused", async () => {
		// Without its parentheses this would be `(^sparkasse-…\.de)|(ksk-…\.de$)` and match inside other domains.
		await saveBrandOwner(entry({ domainPattern: "^sparkasse-[a-z0-9-]+\\.example|ksk-[a-z0-9-]+\\.example$" }), "operator", "x");
		const directory = await loadDirectory();
		expect(directory.lookup("sparkasse-nord.example")?.owner.id).toBe("example-bank");
		expect(directory.lookup("ksk-sued.example")?.owner.id).toBe("example-bank");
		expect(directory.lookup("sparkasse-nord.example.evil.com")).toBeUndefined();
		expect(directory.lookup("other-ksk-sued.example")).toBeUndefined();
		await expect(saveBrandOwner(entry({ id: "broad", domains: ["broad.de"], domainPattern: "^.*$" }), "operator", "x")).rejects.toThrow("too broad: it matches example.com");
		await expect(saveBrandOwner(entry({ id: "redos", domains: ["redos.de"], domainPattern: "^(a+)+\\.de$" }), "operator", "x")).rejects.toThrow("nest quantifiers");
	});

	test("an international domain is kept in ASCII, the form a fetched page's hostname has", async () => {
		const saved = await saveBrandOwner(entry({ id: "buecher", domains: ["Bücher.de"], channel: { kind: "email", address: "phishing@xn--bcher-kva.de" }, source: "https://www.xn--bcher-kva.de/phishing" }), "operator", "x");
		expect(saved.domains).toEqual(["xn--bcher-kva.de"]);
		expect((await loadDirectory()).lookup("xn--bcher-kva.de")?.owner.id).toBe("buecher");
	});

	test("a disabled entry matches nothing and hides its domain from its group's pattern", async () => {
		await saveBrandOwner(entry({ id: "vb-example", domains: ["volksbank-example.de"] }), "operator", "member bank");
		expect((await loadDirectory()).lookup("volksbank-example.de")?.owner.id).toBe("vb-example");
		await setBrandOwnerEnabled("vb-example", false, "discovery", "disabled after 2 bounces in a row");
		const directory = await loadDirectory();
		expect(directory.lookup("volksbank-example.de")).toBeUndefined();
		expect(directory.isDisabled("volksbank-example.de")).toBe(true);
		const changes = await listBrandOwnerChanges("vb-example");
		expect(changes.at(-1)).toMatchObject({ actor: "discovery", reason: "disabled after 2 bounces in a row", before: { enabled: true }, after: { enabled: false } });
		await expect(setBrandOwnerEnabled("nobody", true, "operator", "x")).rejects.toThrow(BrandDirectoryError);
	});
});
