import { registrableDomain } from "../security/security";
import type { AbuseEmailDraft } from "./draft";

/**
 * A spam filter's refusal of the report's content, not of the mailbox: the
 * server calls the mail spam or names a URL blocklist. A report names the
 * site it reports, and a phishing domain is soon on the blocklists spam
 * filters look up for every host a mail names (Spamhaus DBL, SURBL, URIBL):
 * Proton refused the report of direktlieferung.click, listed in the DBL, with
 * `550 5.7.0 Rejected by spam filter` (case 387677458209443842, 2026-12-05).
 * A refusal of the sender's address (`blocked using zen.spamhaus.org`) is no
 * refusal of the content, nor is one of the sender (`sender domain
 * blacklisted`, `your IP is listed as spam source`).
 */
export function isContentRefusal(diagnostic: string): boolean {
	if (/\b(?:sender|client|your (?:IP|domain|server)|IP address|source IP)\b/i.test(diagnostic)) return false;
	return /\bspam\b|\b(?:DBL|SURBL|URIBL)\b|\b(?:block|black)[- ]?listed\b[^;\n]{0,60}?\b(?:URL|URI|link|domain)s?\b|\b(?:URL|URI|link|domain)s?\b[^;\n]{0,60}?\b(?:block|black)[- ]?listed\b/i.test(diagnostic);
}

const URL_PATTERN = /https?:\/\/[^\s<>'"`]+/gi;
const URL_HOST = /^https?:\/\/([^/?#:\s]+)/i;

/**
 * A host name no link extractor reads: spaces around each dot. Filters undo
 * the analysts' notations before their blocklist lookup (Rspamd's
 * url_suspect turns `hxxp`, `[.]`, `(.)`, `{.}`, ` dot ` and Unicode dots
 * back into the URL), and extract a host only from a contiguous
 * `label.tld`, so `evil . example` is read as words.
 */
export function unlinkedHost(host: string): string {
	return host.split(".").join(" . ");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `text` with every host of the registrable `domains` unlinked: a URL on one
 * loses its scheme, and every name of one is unlinked wherever it stands (in
 * a URL, an address, prose, a file name like `evil.example-1.png`), with its
 * subdomain labels.
 */
function unlinkHosts(text: string, domains: ReadonlySet<string>): string {
	const listed = (host: string) => domains.has(registrableDomain(host.toLowerCase()) ?? "");
	const linked = text.replace(URL_PATTERN, (url) => listed(url.match(URL_HOST)?.[1] ?? "") ? url.replace(/^https?:\/\//i, "") : url);
	return [...domains].reduce(
		(result, domain) => result.replace(new RegExp(`(?<![a-z0-9-])(?:[a-z0-9-]+\\.)*${escapeRegExp(domain)}(?![a-z0-9])`, "gi"), unlinkedHost),
		linked,
	);
}

/**
 * What a mail unlinks: the hosts of `reported` (the target and its observed
 * URLs, which name the site also when the target is its address) and every
 * linked host, but for those of `keepUrls` (our case page, the impersonated
 * brand's site), which are no blocklisted names and stay links.
 */
type UnlinkParams = { reported: readonly string[]; keepUrls: readonly (string | null | undefined)[] };

const hostOf = (value: string) => value.match(URL_HOST)?.[1] ?? value;

/** The hosts `text` names, the reported ones first, and the registrable domains among them to unlink. */
function reportedDomains(text: string, params: UnlinkParams): { named: string[]; domains: Set<string> } {
	const kept = new Set(params.keepUrls.flatMap((url) => {
		const host = url?.match(URL_HOST)?.[1];
		const domain = host && registrableDomain(host);
		return domain ? [domain] : [];
	}));
	const named = [...params.reported.map(hostOf), ...text.match(URL_PATTERN)?.map(hostOf) ?? []];
	const domains = new Set(named.flatMap((host) => {
		const domain = registrableDomain(host.toLowerCase());
		return domain && !kept.has(domain) ? [domain] : [];
	}));
	return { named, domains };
}

/**
 * The texts of a later message on a route whose report went out unlinked (a
 * follow-up, a host-move or retraction notice, an answer to a decision),
 * unlinked the same way and together, so a host one names is unlinked in all:
 * the filter that refused the report would refuse them too. The resend's note
 * already told the provider how the names are written.
 */
export function unlinkedTexts(texts: readonly string[], params: UnlinkParams): string[] {
	const { domains } = reportedDomains(texts.join("\n"), params);
	return domains.size ? texts.map((text) => unlinkHosts(text, domains)) : [...texts];
}

/**
 * The report once more for a mailbox whose spam filter refused it
 * (`isContentRefusal`): every host it names is unlinked (`UnlinkParams`); the
 * note after the greeting says how the names are written. A draft that names
 * no host to unlink comes back as it is.
 */
export function unlinkedDraft(draft: AbuseEmailDraft, params: UnlinkParams): AbuseEmailDraft {
	const { named, domains } = reportedDomains(`${draft.subject}\n${draft.body}`, params);
	if (!domains.size) return draft;
	const example = unlinkedHost(named.map((host) => host.toLowerCase()).find((host) => domains.has(registrableDomain(host) ?? ""))!);
	const note = `Your mail server refused our earlier report as spam: a reported site's domain is on spam blocklists, and the report names it. This copy writes the reported host names with spaces around each dot (${example}), so filters do not read them as links; remove the spaces to get the address.`;
	const [greeting, ...rest] = unlinkHosts(draft.body, domains).split("\n\n");
	return {
		...draft,
		subject: unlinkHosts(draft.subject, domains),
		body: [greeting, note, ...rest].join("\n\n"),
	};
}
