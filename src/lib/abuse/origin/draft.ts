import { serviceIdentity } from "../../network/service_identity";
import type { AbuseProviderRoute, AbuseReport } from "../schema";
import { abuseCaseTag } from "../mail/correlation";
import type { AbuseEmailDraft } from "../mail/draft";
import { boundedQuote } from "../mail/copied_passage";
import { humanizeOrganization, recipientGreeting } from "../mail/shared";
import { defangCommand } from "../../malware/defang";
import { readOriginHostSnapshot, type KitCollectedData, type OriginHostSnapshot } from "./snapshot";
import { passiveDnsSourceLabel } from "../../network/passive_dns";
import { formatUtcDateTime } from "../../util/date_time";
import { andList } from "../../util/text";

/** Domains listed in the body; the attached evidence always has all of them. */
const MAX_DOMAINS_IN_BODY = 40;
/** Certificate/registration details shown per domain before deferring to the evidence file. */
const MAX_CERTIFICATES_IN_BODY = 10;

type Certificate = NonNullable<OriginHostSnapshot["servers"][number]["certificate"]>;
type Server = OriginHostSnapshot["servers"][number];

/** The proxy in front of the site, by name. */
const proxyOf = (snapshot: OriginHostSnapshot) => snapshot.proxy ?? "Cloudflare";

function line(value: string): string {
	return value.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

/** The name an origin host report greets its provider by. */
export function originHostRecipientLabel(snapshot: OriginHostSnapshot): string {
	return humanizeOrganization(line(snapshot.providerLabel));
}

function issuerName(issuer: string): string {
	return line(issuer.match(/(?:^|,\s*)O=([^,]+)/)?.[1] ?? issuer.match(/(?:^|,\s*)CN=([^,]+)/)?.[1] ?? issuer);
}

const SENSITIVE_DATA: readonly KitCollectedData[] = ["password", "one-time 2FA codes", "authenticator codes", "backup codes", "payment card details", "identity details"];

/** The site's abuse in a host's words: "phishing" or "malware distribution". */
function abuseNoun(kit: OriginHostSnapshot["kit"]): string {
	return kit.abuse === "malware" ? "malware distribution" : "phishing";
}

function stolenData(kit: OriginHostSnapshot["kit"]): string {
	if (kit.abuse === "malware") return "delivers malware to visitors";
	const sensitive = kit.collects.filter((item) => SENSITIVE_DATA.includes(item) && item !== "password");
	const subject = kit.abuse === "payment_fraud" ? "payment details" : "account credentials";
	return `steals ${subject}${sensitive.length ? `, including ${andList(sensitive)}` : ""}`;
}

function certificateLine(domain: string, certificate: Certificate, registeredAt: string | undefined): string[] {
	const issued = formatUtcDateTime(certificate.notBefore);
	const registered = formatUtcDateTime(registeredAt);
	return [
		`- ${domain}: ${issued ? `issued ${issued}` : "certificate"}${registered ? `, domain registered ${registered}` : ""}`,
		`  SHA-256 ${certificate.fingerprint256}`,
	];
}

function originIntro(snapshot: OriginHostSnapshot, domains: number): string[] {
	const servers = snapshot.servers;
	if (servers.length === 0) {
		return [
			`Cloudflare named you as the host of the ${abuseNoun(snapshot.kit)} site ${snapshot.originalDomain}, which ${stolenData(snapshot.kit)}. Please find the service behind it, suspend it, and preserve its data for law enforcement.`,
			...historicalAddresses(snapshot),
		];
	}
	const subject = servers.length === 1 ? "A server in your network runs" : `${servers.length} servers in your network run`;
	return [
		`${subject} a ${abuseNoun(snapshot.kit)} operation that ${stolenData(snapshot.kit)}. Please suspend ${servers.length === 1 ? "it" : "them"} and preserve ${servers.length === 1 ? "its" : "their"} data for law enforcement.`,
		"",
		servers.length === 1
			? `Server: ${servers[0]!.ip}${servers[0]!.prefix || servers[0]!.asn ? ` (${[servers[0]!.prefix, servers[0]!.asn ? `AS${servers[0]!.asn}` : undefined].filter(Boolean).join(", ")})` : ""}`
			: ["Servers:", ...servers.map((server) => `- ${server.ip}${server.prefix || server.asn ? ` (${[server.prefix, server.asn ? `AS${server.asn}` : undefined].filter(Boolean).join(", ")})` : ""}`)].join("\n"),
		"",
		`Phishing domain${domains === 1 ? "" : "s"} served from ${servers.length === 1 ? "it" : "them"}:`,
	];
}

const MAX_HISTORICAL_IN_BODY = 5;

/** Unverified addresses in the host's networks the site resolved to before Cloudflare: leads, labelled as such. */
function historicalAddresses(snapshot: OriginHostSnapshot): string[] {
	const shown = snapshot.historicalResolutions.slice(0, MAX_HISTORICAL_IN_BODY);
	if (!shown.length) return [];
	const sources = [...new Set(shown.flatMap(({ sources }) => sources))].map(passiveDnsSourceLabel);
	const hidden = snapshot.historicalResolutions.length - shown.length;
	return [
		"",
		`Before it moved behind ${proxyOf(snapshot)}, the site resolved to ${shown.length === 1 ? "this address" : "these addresses"} in your network (passive DNS, ${andList(sources)}). ${shown.length === 1 ? "It no longer serves" : "They no longer serve"} the site, so this is unverified, but the customer who held ${shown.length === 1 ? "it" : "them"} then may be the one behind it:`,
		...shown.map((resolution) => `- ${resolution.ip} (${resolution.host}, last seen ${formatUtcDateTime(resolution.lastSeen)})`),
		...(hidden ? [`- and ${hidden} more, listed in the attached evidence`] : []),
	];
}

const MATCHED: Readonly<Record<NonNullable<Server["proof"]>["matches"][number]["kind"], string>> = {
	page_body: "the phishing page we captured (same HTML, byte for byte apart from the domain name)",
	page_structure: "the page template we captured (same HTML structure)",
	kit_file: "a byte-identical captured kit file",
	payload: "the reported payload",
};

const DISCOVERY: Readonly<Record<Server["discovery"], string>> = {
	tls_sweep: "a sweep of your network",
	dns_history: "the domain's DNS history (passive DNS)",
	bypass_dns: "a DNS name of the domain that points past the proxy (mail, SPF)",
	campaign_site: "another site of the same phishing campaign, served from it",
};

/** How we tied a server we found ourselves to the site: what it served when asked for the site directly. */
function proofLinkage(snapshot: OriginHostSnapshot, server: Server & { proof: NonNullable<Server["proof"]> }): string[] {
	const { proof } = server;
	const matched = [...new Set(proof.matches.map(({ kind }) => MATCHED[kind]))];
	const port = proof.scheme === "https" ? 443 : 80;
	const path = new URL(proof.url).pathname + new URL(proof.url).search;
	return [
		`How the server is tied to ${snapshot.originalDomain} (checked ${formatUtcDateTime(proof.requestedAt)}): ${snapshot.originalDomain} is behind ${proxyOf(snapshot)}, which hides its server. Asked directly for ${snapshot.originalDomain}${path} on port ${port}, not through ${proxyOf(snapshot)}, ${server.ip} answered HTTP ${proof.status} with ${andList(matched)}.`,
		...(server.certificate ? [`It presents a certificate for the domain from ${issuerName(server.certificate.issuer)}:`, ...certificateLine(snapshot.originalDomain, server.certificate, snapshot.originalDomainRegisteredAt)] : []),
		`You can check this with: curl -sk --proto-default ${proof.scheme} --resolve ${snapshot.originalDomain}:${port}:${server.ip.includes(":") ? `[${server.ip}]` : server.ip} ${snapshot.originalDomain}${path}`,
		`We found the server through ${DISCOVERY[server.discovery]}.`,
	];
}

function linkage(snapshot: OriginHostSnapshot): string[] {
	const [first] = snapshot.servers;
	// A sweep that found nothing proves nothing to the host; only a match is worth their time.
	if (!first) return [];
	if (first.proof) return proofLinkage(snapshot, { ...first, proof: first.proof });
	const certificate = first.certificate;
	if (!certificate) return [];
	const issuers = [...new Set([certificate, ...snapshot.siblings.map(({ certificate }) => certificate)].map(({ issuer }) => issuerName(issuer)))];
	const shared = snapshot.servers.every((server) => server.certificate?.fingerprint256 === certificate.fingerprint256);
	const where = snapshot.servers.length === 1 ? `${first.ip}:443` : shared ? `each of these servers on port 443` : "these servers on port 443";
	const siblings = snapshot.siblings.slice(0, MAX_CERTIFICATES_IN_BODY - 1);
	const deferred = snapshot.siblings.length - siblings.length;
	return [
		`How the ${snapshot.servers.length === 1 ? "server is" : "servers are"} tied to ${snapshot.siblings.length ? "these domains" : "this domain"} (observed ${formatUtcDateTime(snapshot.scan.completedAt)}): a request pinned to ${where} returned a byte-identical captured ${snapshot.kit.abuse === "malware" ? "site" : "phishing-kit"} file (same SHA-256), and the TLS endpoint presents a certificate for ${snapshot.siblings.length ? "each domain" : "the domain"} from ${andList(issuers)}:`,
		...certificateLine(snapshot.originalDomain, certificate, snapshot.originalDomainRegisteredAt),
		...siblings.flatMap((sibling) => certificateLine(sibling.domain, sibling.certificate, sibling.registeredAt)),
		...(deferred ? [`- the certificates of the other ${deferred} domains are in the attached evidence`] : []),
		...(shared ? [] : ["The other servers present certificates for the same domain; the attached evidence lists each fingerprint."]),
		`You can check this with: openssl s_client -connect ${first.ip}:443 -servername ${snapshot.originalDomain}`,
		snapshot.servers.some(({ discovery }) => discovery === "dns_history")
			? `We found ${snapshot.servers.length === 1 ? "it" : "them"} in ${snapshot.originalDomain}'s DNS history (passive DNS, ${andList(snapshot.dnsHistory.sources.map(passiveDnsSourceLabel))}): the address${snapshot.servers.length === 1 ? "" : "es"} it resolved to before it moved behind Cloudflare, checked for both the certificate and captured kit bytes.`
			: `We found ${snapshot.servers.length === 1 ? "it" : "them"} by checking ${snapshot.scan.addressesScanned.toLocaleString("en-US")} public IPv4 addresses announced by ${snapshot.networks.map(({ asn }) => `AS${asn}`).join(", ") || "your network"} for both the certificate and captured kit bytes.`,
	];
}

/**
 * The page's own text as the mail quotes it: never runnable, and never a link.
 * A malware page's quote is often the command it hands out (macmorrow.app,
 * production case 380697679325302795: `echo "https://apps.apple.com/…"; echo '…'
 * | base64 -d | zsh`). Its operators are spelled out, and a URL in it loses its
 * scheme: the mail links only what the report vouches for, and a draft with
 * any other link is refused before it is sent. A long quote is shortened
 * (`boundedQuote`): the report states it too, and a mail repeating it reads as
 * a copy of the report.
 */
function quotedPageText(kit: OriginHostSnapshot["kit"]): string | undefined {
	if (!kit.evidenceQuote) return undefined;
	const text = kit.abuse === "malware" ? defangCommand(kit.evidenceQuote) : kit.evidenceQuote;
	return boundedQuote(line(text.replace(/\bhttps?:\/\//gi, "")));
}

function kitSection(snapshot: OriginHostSnapshot): string[] {
	const { kit } = snapshot;
	const lines: string[] = [];
	const quoted = quotedPageText(kit);
	const quote = quoted ? ` The page reads: "${quoted}"` : "";
	if (kit.abuse === "malware") {
		lines.push(`What the kit does: it pushes visitors to download, install or run something.${quote}`);
	} else if (kit.collects.length) {
		lines.push(`What the kit does: it asks victims for their ${andList(kit.collects)}.${quote}`);
	} else if (quote) {
		lines.push(`What the kit does:${quote}`);
	}
	if (kit.exfiltrationTargets.length) {
		lines.push(`In a controlled test with synthetic data, the kit sent what was typed to: ${kit.exfiltrationTargets.join(", ")}.`);
	}
	if (kit.abuse !== "malware" && kit.collects.some((item) => SENSITIVE_DATA.includes(item))) {
		const holder = snapshot.servers.length === 0 ? "The hosting service" : snapshot.servers.length === 1 ? "The server" : "These servers";
		lines.push(`${holder} therefore ${snapshot.servers.length > 1 ? "hold" : "holds"} live victim ${kit.abuse === "payment_fraud" ? "payment data" : "credentials"}.`);
	}
	return lines.length ? ["", ...lines] : [];
}

function cloudflareContext(snapshot: OriginHostSnapshot): string[] {
	const report = snapshot.cloudflareReportId ? ` (report ${snapshot.cloudflareReportId})` : "";
	const siblings = snapshot.siblings.length;
	// We found the server ourselves: the proof above is the whole story.
	if (!snapshot.sourceMessageId) return siblings ? ["", `The other ${siblings === 1 ? "domain serves" : `${siblings} domains serve`} byte-identical kit files (same SHA-256 on urlscan.io) and answer on the same server.`] : [];
	return [
		"",
		`${snapshot.originalDomain} is behind Cloudflare. Cloudflare processed our ${snapshot.kit.abuse === "malware" ? "malware" : "phishing"} report${report} and named ${snapshot.recipient} as the host.${siblings ? ` The other ${siblings === 1 ? "domain serves" : `${siblings} domains serve`} byte-identical kit files (same SHA-256 on urlscan.io).` : ""}`,
	];
}

function evidence(snapshot: OriginHostSnapshot, caseUrl: string | undefined, attachmentNames: readonly string[]): string[] {
	const described = attachmentNames.map((name) => name === "origin-host-evidence.txt"
		? "the full content-hash, certificate and network checks (origin-host-evidence.txt)"
		: /\.png$/i.test(name) ? `a screenshot of the ${abuseNoun(snapshot.kit)} page (${name})` : name);
	return [
		"",
		...(caseUrl ? [`Evidence (screenshot, archived page, analysis): ${caseUrl}`] : []),
		...(described.length ? [`Attached: ${andList(described)}.`] : []),
	];
}

function actions(snapshot: OriginHostSnapshot, domains: number): string[] {
	const servers = snapshot.servers.length;
	const victims = snapshot.kit.abuse !== "malware" && snapshot.kit.collects.length
		? "; the stored data identifies victims who need to be warned"
		: "";
	return [
		"",
		"We ask you to:",
		servers
			? `1. Suspend the ${servers === 1 ? "server" : "servers"}${domains > 1 ? `, so ${domains === 2 ? "both" : `all ${domains}`} domains go offline at once` : ""}.`
			: `1. Identify and suspend the service hosting ${snapshot.originalDomain}.`,
		`2. Preserve the disk, logs, and customer and payment records for law enforcement${victims}.`,
		"3. Check the same customer's other services for the same kit.",
		"4. Confirm receipt and tell us what action you took.",
	];
}

export function createOriginHostEmailDraft(input: {
	report: Pick<AbuseReport, "id" | "submissionId">;
	route: Pick<AbuseProviderRoute, "resolutionSnapshot">;
	attachmentNames?: string[];
}): AbuseEmailDraft | undefined {
	const snapshot = readOriginHostSnapshot(input.route.resolutionSnapshot);
	if (!snapshot) return undefined;
	const providerLabel = originHostRecipientLabel(snapshot);
	const caseUrl = input.report.submissionId ? `${serviceIdentity.url}/submissions/${input.report.submissionId.toString()}` : undefined;
	const attachmentNames = [...new Set((input.attachmentNames ?? []).map(line).filter(Boolean))].slice(0, 15);
	const domains = [snapshot.originalDomain, ...snapshot.siblings.map(({ domain }) => domain)];
	const shownDomains = domains.slice(0, MAX_DOMAINS_IN_BODY);
	const hiddenDomains = domains.length - shownDomains.length;
	const body = [
		recipientGreeting(providerLabel),
		"",
		...originIntro(snapshot, domains.length),
		...(snapshot.servers.length
			? [
				...shownDomains.map((domain) => `- ${domain}${domain === snapshot.originalDomain ? ` (behind ${proxyOf(snapshot)})` : ""}`),
				...(hiddenDomains ? [`- and ${hiddenDomains} more, listed in the attached evidence`] : []),
				"",
			]
			: []),
		...linkage(snapshot),
		...kitSection(snapshot),
		...cloudflareContext(snapshot),
		...evidence(snapshot, caseUrl, attachmentNames),
		...actions(snapshot, domains.length),
		"",
		"Thank you,",
		serviceIdentity.name,
		serviceIdentity.mailbox,
		serviceIdentity.url,
	].join("\n").trim().slice(0, 20_000);
	const kitLabel = snapshot.kit.abuse === "malware" ? "malware distribution site" : snapshot.kit.abuse === "payment_fraud" ? "payment phishing kit" : "credential phishing kit";
	const location = snapshot.servers.length === 1
		? `on ${snapshot.servers[0]!.ip}`
		: snapshot.servers.length
			? `on ${snapshot.servers.length} servers`
			: `for ${snapshot.originalDomain}`;
	const reportReference = snapshot.cloudflareReportId ? ` (Cloudflare report ${snapshot.cloudflareReportId})` : "";
	return {
		subject: `[${serviceIdentity.name}] [${abuseCaseTag(input.report.id)}] ${snapshot.kit.abuse === "malware" ? "Malware" : "Phishing"} abuse: ${kitLabel} ${location}${reportReference}`,
		body,
		recipientLabel: providerLabel,
	};
}
