import type { ReviewedCase } from "./replay";

/**
 * Synthetic reconstructions of the failure modes in brand_own_site, flow
 * and ai tests, plus ordinary negative controls. The labels describe the
 * intended decision on this capture, independent of the recorded answer.
 * These examples cannot estimate the error rate of deployed models.
 */
const brand = "Example Cooperative";
const official = "https://www.example.org/";
const quote = "Sign in to Example Cooperative";
const answer = {
	finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: quote, collectionFieldRefs: ["f1"],
	lureKind: "none", hiddenFrameRef: "", mobileHandoff: false, impersonatedBrand: brand, brandOfficialUrl: official,
	brandEvidenceSource: "page_text", brandEvidenceQuote: brand,
};
const signIn = {
	text: quote, html: '<input type="password">', officialUrl: official, answer,
	ownership: "unavailable" as const,
};
const noReport = { report: [], review: [] };
const link = { ...signIn, text: quote, html: "<a>Sign in</a>", answer: { ...answer, collectionFieldRefs: [], lureKind: "navigation" } };
const benign = {
	finding: "benign", phishingBasis: "none", evidenceQuote: "", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "",
	mobileHandoff: false, impersonatedBrand: "", brandOfficialUrl: "", brandEvidenceSource: "none", brandEvidenceQuote: "",
};

export const reviewedExamples: ReviewedCase[] = [
	{
		id: "verified-mirror", campaign: "regional-sign-in", split: "development", source: "withdrawn",
		rationale: "The brand's own register link establishes ownership of this regional sign-in.",
		pages: [{ ...signIn, url: "https://regional.example.net/", ownership: "verified" }],
		expected: noReport,
	},
	{
		id: "plain-sign-in", campaign: "regional-sign-in", split: "development", source: "withdrawn",
		rationale: "The brand lookup failed and the page submitted only to its own host.",
		pages: [{ ...signIn, url: "https://regional.example.net/signin", dataSent: [
			{ url: "https://regional.example.net/auth", method: "POST", sameSite: true, fields: ["password"] },
		] }],
		expected: { report: [], review: ["https://regional.example.net/signin"] },
	},
	{
		id: "independent-transfer", campaign: "disputed-collection", split: "development", source: "confirmed",
		rationale: "Even a verified page needs action when its form demonstrably sends passwords to an unrelated collector.",
		pages: [{ ...signIn, url: "https://checkout.example.net/session", ownership: "verified", dataSent: [
			{ url: "https://unrelated.example.com/form", method: "POST", sameSite: false, fields: ["password"] },
		] }],
		expected: { report: ["https://checkout.example.net/session"], review: [] },
	},
	{
		id: "ordinary-home", campaign: "ordinary-guide", split: "development", source: "unreported",
		rationale: "This informational page does not request personal information.",
		pages: [{ url: "https://guide.example.com/", text: "Guide to local services", html: "", answer: benign }],
		expected: noReport,
	},
	{
		id: "sign-in-with-transfer", campaign: "confirmed-collector", split: "evaluation", source: "confirmed",
		rationale: "The lookup failed, but the page transmitted a synthetic password to an unrelated host.",
		pages: [{ ...signIn, url: "https://mirror.example.net/session", dataSent: [
			{ url: "https://collector.example.com/record", method: "POST", sameSite: false, fields: ["password"] },
		] }],
		expected: { report: ["https://mirror.example.net/session"], review: [] },
	},
	{
		id: "linked-sign-in", campaign: "merchant-outage", split: "evaluation", source: "withdrawn",
		rationale: "An ordinary link cannot inherit proof from an unresolved sign-in. Only the sign-in needs human review.",
		pages: [{ ...link, url: "https://merchant.example.com/guide" }, { ...signIn, url: "https://login.example.net/account" }],
		expected: { report: [], review: ["https://login.example.net/account"] },
	},
	{
		id: "quoted-text-absent", campaign: "reading-error", split: "evaluation", source: "unreported",
		rationale: "The classifier's quote occurs nowhere on the captured page.",
		pages: [{ ...signIn, url: "https://news.example.net/", text: "News from Example Cooperative", html: "" }],
		expected: noReport,
	},
	{
		id: "imagined-logo", campaign: "reading-error", split: "evaluation", source: "unreported",
		rationale: "The asserted visual evidence cannot be checked because the capture has no screenshot.",
		pages: [{ ...signIn, url: "https://docs.example.net/", text: "Sign in", answer: { ...answer, evidenceQuote: "Sign in", brandEvidenceSource: "screenshot_visual" } }],
		expected: noReport,
	},
	{
		id: "exact-target", campaign: "linked-payment", split: "evaluation", source: "confirmed",
		rationale: "A directory page links to an impostor. Only the second page solicits payment.",
		pages: [
			{ url: "https://directory.example.com/list", text: "Directory", html: "", answer: benign },
			{ ...signIn, url: "https://payment.example.net/billing", text: "Pay Example Cooperative", ownership: "inconclusive",
				html: '<input name="payment">', answer: { ...answer, evidenceQuote: "Pay Example Cooperative", phishingBasis: "payment_fraud" } },
		],
		expected: { report: ["https://payment.example.net/billing"], review: [] },
	},
	{
		id: "unproven-link", campaign: "link-only", split: "evaluation", source: "unreported",
		rationale: "The page only links out. No subsequent step collected information.",
		pages: [{ ...link, url: "https://catalog.example.com/help", ownership: "inconclusive" }],
		expected: noReport,
	},
];
