import { describe, expect, test } from "bun:test";

import type { VisitDataSent, WebsiteSiteClassification } from "../types";
import { isNavigationLure, provenLures, UNPROVEN_LURE_CLAIM } from "./lures";

const DOORWAY = "https://ec-bet365.com/";
const TRACKER = "https://goplayredirect.online/dea452b79e2c";
const KIT = "https://bet365-acceso.example.net/login";

const navigation: WebsiteSiteClassification = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Iniciar sesión", lure: "navigation" };
const notice: WebsiteSiteClassification = { ...navigation, evidenceQuote: "Tu cuenta ha sido suspendida", lure: "deceptive_notice" };
const kitForm: WebsiteSiteClassification = { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Contraseña", collectionFields: [{ ref: "f1", control: "input[type=password]" }] };
const nothing: WebsiteSiteClassification = { finding: "benign" };
const unproven: WebsiteSiteClassification = { finding: "insufficient_evidence", rejectedClaim: UNPROVEN_LURE_CLAIM };
const toBot: VisitDataSent = { url: "https://api.telegram.org/bot1:x/sendMessage", method: "POST", fields: ["email"], sameSite: false };

/** The verdicts of a walk's sites, each judged on the page at its position. */
const walk = (...sites: Array<[string, WebsiteSiteClassification]>) => new Map(sites.map(([url, classification], position) => [new URL(url).hostname, { position, classification }]));
const findings = (verdicts: ReturnType<typeof provenLures>) => Object.fromEntries([...verdicts].map(([site, { classification }]) => [site, classification]));

describe("a page that only links to a sign-in or registration elsewhere", () => {
	test("is not phishing when the page it led to collected nothing", () => {
		expect(findings(provenLures(walk([DOORWAY, navigation], [TRACKER, nothing]), [{ url: DOORWAY }, { url: TRACKER }]))).toEqual({
			"ec-bet365.com": unproven,
			"goplayredirect.online": nothing,
		});
		// Nor when the visit never got past it.
		expect(findings(provenLures(walk([DOORWAY, navigation]), [{ url: DOORWAY }]))).toEqual({ "ec-bet365.com": unproven });
	});

	test("stands when a site the walk reached after it collects the data, through its fields or what its pages sent", () => {
		expect(findings(provenLures(walk([DOORWAY, navigation], [TRACKER, nothing], [KIT, kitForm]), []))["ec-bet365.com"]).toBe(navigation);
		// The kit's own page was taken for a lure too, but sent the visit's values to a bot: it collects.
		const kitLure = { ...navigation, evidenceQuote: "Acceder" };
		expect(findings(provenLures(walk([DOORWAY, navigation], [KIT, kitLure]), [{ url: DOORWAY }, { url: KIT, dataSent: [toBot] }]))).toEqual({
			"ec-bet365.com": navigation,
			"bet365-acceso.example.net": kitLure,
		});
	});

	test("stands when its own pages sent the visit's values off", () => {
		expect(findings(provenLures(walk([DOORWAY, navigation]), [{ url: DOORWAY, dataSent: [toBot] }]))["ec-bet365.com"]).toBe(navigation);
		expect(findings(provenLures(walk([DOORWAY, navigation]), [{ url: DOORWAY, dataSent: [] }]))["ec-bet365.com"]).toEqual(unproven);
	});

	test("is not proven by a site shown before it, nor by another lure that collected nothing", () => {
		expect(findings(provenLures(walk([KIT, kitForm], [DOORWAY, navigation]), []))).toEqual({ "bet365-acceso.example.net": kitForm, "ec-bet365.com": unproven });
		expect(findings(provenLures(walk([DOORWAY, navigation], [KIT, navigation]), []))).toEqual({ "ec-bet365.com": unproven, "bet365-acceso.example.net": unproven });
	});

	test("a deceptive notice, a page that collects itself, and every other verdict stand as judged", () => {
		const malware: WebsiteSiteClassification = { finding: "malware", evidenceQuote: "curl | sh" };
		// A lure whose model also cited fields collects itself: it is no navigation lure.
		const collecting = { ...navigation, collectionFields: kitForm.collectionFields! };
		for (const classification of [notice, kitForm, malware, nothing, collecting, { ...navigation, lure: undefined }]) {
			expect(findings(provenLures(walk([DOORWAY, classification]), []))["ec-bet365.com"]).toBe(classification);
		}
		expect([navigation, notice, kitForm, collecting, { ...navigation, finding: "benign" as const }].map(isNavigationLure)).toEqual([true, false, false, false, false]);
	});
});
