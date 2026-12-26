import { expect, test } from "bun:test";

import { connectionText } from "./connections";
import type { DossierIndicator, DossierSite } from "./dossier";

function site(url: string): DossierSite {
	return { url } as DossierSite;
}

function direct(kind: DossierIndicator["kind"], value: string, sites: string[]): DossierIndicator {
	return { kind, value, links: true, evidence: {}, sites };
}

test("connectionText finds a 2-hop indirect link in a 5-site equal-degree graph where the first site reaches every other site directly", () => {
	const a = "https://a.example.org/";
	const b = "https://b.example.net/";
	const c = "https://c.example.com/";
	const d = "https://d.example.edu/";
	const e = "https://e.example.io/";
	const dossier = {
		sites: [a, b, c, d, e].map(site),
		indicators: [
			direct("kit_fingerprint", "k1", [a, b, c]),
			direct("ad_account", "acc1", [a, d, e]),
			direct("ad_pixel", "pix1", [b, c]),
			direct("operator_server", "srv1", [d, e]),
		],
	};

	const english = connectionText(dossier, "en");
	const german = connectionText(dossier, "de");
	expect(english).toContain("b.example.net and d.example.edu are connected indirectly through a.example.org");
	expect(german).toContain("b.example.net und d.example.edu sind über a.example.org mittelbar verbunden");
});

test("connectionText finds a 2-hop indirect link in a larger component after a disconnected 2-site pair", () => {
	const a = "https://a.example.org/";
	const b = "https://b.example.net/";
	const c = "https://c.example.com/";
	const d = "https://d.example.edu/";
	const e = "https://e.example.io/";
	const dossier = {
		sites: [a, b, c, d, e].map(site),
		indicators: [
			direct("kit_fingerprint", "pair", [a, b]),
			direct("ad_pixel", "chain-left", [c, d]),
			direct("ad_account", "chain-right", [d, e]),
		],
	};

	const english = connectionText(dossier, "en");
	const german = connectionText(dossier, "de");
	expect(english).toContain("c.example.com and e.example.io are connected indirectly through d.example.edu");
	expect(german).toContain("c.example.com und e.example.io sind über d.example.edu mittelbar verbunden");
});

test("connectionText does not invent an indirect connection when every connected pair is already direct", () => {
	const a = "https://a.example.org/";
	const b = "https://b.example.net/";
	const c = "https://c.example.com/";
	const d = "https://d.example.edu/";
	const dossier = {
		sites: [a, b, c, d].map(site),
		indicators: [
			direct("kit_fingerprint", "pair-1", [a, b]),
			direct("ad_account", "pair-2", [c, d]),
		],
	};

	expect(connectionText(dossier, "en")).not.toContain("connected indirectly");
	expect(connectionText(dossier, "de")).not.toContain("mittelbar verbunden");
});
