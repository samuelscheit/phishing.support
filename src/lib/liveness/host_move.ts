import { AbuseRepository } from "../abuse/repository";
import { presentedCertificate, type TlsProbe } from "../abuse/origin/sweep";
import { SubmissionsEntity } from "../db/entities/submissions";
import { urlHostname } from "../network/url";
import type { PageFingerprints } from "../website/page_fingerprint";
import type { SiteCheckDependencies, SiteCheckResult } from "./check";
import { loadContentReference, pageMatches, verifyReportedContent, type ContentVerificationDependencies } from "./content";
import { kitProofFiles, servedKitFiles, type KitProofFile } from "./kit_files";
import { attributeHosting, hostingChange, hostingIdentities, hostingKey, hostingNetwork, networkIdentities, routedHosting, addressIdentity, type HostingChange, type NetworkLookup, type SiteHosting } from "./hosting";
import { isUp } from "./layer";
import { HOST_MOVED_EVENT, hostMovesOf, type HostMove, type MoveContent } from "./moves";
import type { SiteCheck } from "./schema";

const CERTIFICATE_TIMEOUT_MS = 5_000;

export type HostMoveDependencies = {
	/** The network of an address; production asks RIPEstat. */
	network?: NetworkLookup;
	/** The certificate an address presents for a name; production completes a TLS handshake. */
	certificate?: TlsProbe;
	/** The captured files that prove the site is the reported one; production reads the case's capture (`kitProofFiles`). */
	proofFiles?: (params: { submissionId: bigint | null; host: string; reportId: bigint }) => Promise<KitProofFile[]>;
	/** Content verification for moved hosts whose scripts rotated or that cloak datacenter requests (`verifyReportedContent`). */
	verifyContent?: typeof verifyReportedContent;
	/** Dependencies forwarded to `verifyReportedContent` (e.g. `visitSite` in tests). */
	verify?: ContentVerificationDependencies;
};

/** The reported site's target, as a move is judged and recorded for it. */
export type MoveTarget = { targetId: bigint; reportId: bigint; url: string };

/** The check's addresses with their networks; addresses the previous check attributed are not looked up again. */
export async function attributeCheck(result: SiteCheckResult, previous: SiteCheck | undefined, dependencies: HostMoveDependencies): Promise<SiteCheckResult> {
	if (!result.hosting) return result;
	return { ...result, hosting: await attributeHosting(result.hosting, previous?.hosting, dependencies.network) };
}

/**
 * The hosting the current check is compared with: the last check whose
 * networks were all known (one failed lookup must not stand in for where the
 * site was), else the addresses the report was routed on.
 */
function baselineOf(checks: readonly SiteCheck[], routed: SiteHosting | undefined, reportedAt: Date): { hosting: SiteHosting; since: Date } | undefined {
	const last = checks.findLast((check) => check.hosting && hostingKey(check.hosting) !== undefined);
	if (last?.hosting) return { hosting: last.hosting, since: last.checkedAt };
	return routed ? { hosting: routed, since: reportedAt } : undefined;
}

/**
 * Every network and address the site was seen at since it was reported: as
 * routed, at every check (those made before checks recorded networks by
 * their addresses), and at either end of every move.
 */
function seenNetworks(routed: SiteHosting | undefined, checks: readonly SiteCheck[], moves: readonly HostMove[]): Set<string> {
	const seen = new Set<string>();
	for (const hosting of [routed, ...checks.map((check) => check.hosting)]) {
		for (const address of hosting?.addresses ?? []) for (const identity of networkIdentities(address)) seen.add(identity);
	}
	// An address counts where its network was known, or where the check predates recording networks;
	// one whose lookup failed proves nothing, or a failed lookup would hide the move it found.
	const known = (hosting: SiteHosting | null | undefined) => (hosting?.addresses ?? []).filter((address) => networkIdentities(address).length).map(({ ip }) => ip);
	for (const address of [...known(routed), ...checks.flatMap((check) => (check.hosting ? known(check.hosting) : check.resolvedAddresses))]) seen.add(addressIdentity(address));
	for (const move of moves) {
		for (const network of [move.from, move.to]) {
			for (const identity of networkIdentities(network)) seen.add(identity);
			for (const address of network.addresses) seen.add(addressIdentity(address));
		}
	}
	return seen;
}

const queueMoveReport = (move: HostMove, reportId: bigint) => AbuseRepository.enqueueJobOnce({
	jobType: "report_host_move",
	reportId,
	payload: { key: move.key },
	dedupeKey: `host-move:${move.key}`,
});

/**
 * Page matches from the most recent `online` check already at `currentKey`,
 * provided no later check at `currentKey` found the site removed, parked,
 * taken down, or serving a different live page.
 */
function priorMatchedPagesAtHost(
	checks: readonly SiteCheck[],
	currentKey: string,
	reference: readonly PageFingerprints[],
	fallbackUrl: string,
): Array<{ kind: "page_body" | "page_structure"; url: string; sha256: string }> {
	if (!reference.length) return [];
	for (let index = checks.length - 1; index >= 0; index -= 1) {
		const check = checks[index]!;
		if (!check.hosting || hostingKey(check.hosting) !== currentKey) break;
		if (check.state === "online") {
			return pageMatches(check.pageFingerprints, reference, check.finalUrl ?? fallbackUrl)
				.filter((match): match is { kind: "page_body" | "page_structure"; url: string; sha256: string } => match.kind === "page_body" || match.kind === "page_structure");
		}
		if (check.state !== "redirected" && check.state !== "unreachable") break;
	}
	return [];
}

export type ObservedMove = {
	/** The move this check recorded, newly or with its content confirmed now. */
	move?: HostMove;
	/** The check before this one found a move: this check is that move's recheck. */
	recheck: boolean;
};

/**
 * Whether the check finds the site at a network it was never seen at since
 * the report, and if so whether it still serves what was reported there,
 * recorded as a durable `site.host_moved` event. A return to a network seen
 * before is no move, so a site flapping between two hosts moves once.
 *
 * The content counts as served only when the check found the site up and
 * the new hosting returned, byte for byte, at least one file only the
 * reported site's kit serves (`kitProofFiles`); a move whose content was
 * not confirmed is checked again while the site stays there. The record is
 * written before the check itself and the report job is queued once per
 * move, also by a retry that finds the move already confirmed.
 */
export async function observeHostMove(params: {
	target: MoveTarget;
	result: SiteCheckResult;
	checks: readonly SiteCheck[];
	jobId?: bigint;
}, dependencies: SiteCheckDependencies & HostMoveDependencies = {}): Promise<ObservedMove> {
	const { target, result, checks } = params;
	const [row, report, events] = await Promise.all([
		AbuseRepository.getTarget(target.targetId),
		AbuseRepository.getReport(target.reportId),
		AbuseRepository.listEvents(target.reportId),
	]);
	const recorded = hostMovesOf(events).filter((move) => move.targetId === target.targetId.toString());
	const previous = checks.at(-1);
	const recheck = previous !== undefined && recorded.some((move) => move.at === previous.checkedAt.toISOString());
	const current = result.hosting;
	// Only a domain can move: an address is where it is.
	if (!current?.addresses.length || row?.targetType !== "domain" || !report) return { recheck };
	const routed = routedHosting(row.resolverSnapshot);
	const baseline = baselineOf(checks, routed, report.createdAt);
	const currentKey = hostingKey(current);
	if (!baseline || !currentKey) return { recheck };

	const key = `${target.targetId.toString()}->${currentKey}`;
	let change: HostingChange | undefined = hostingChange(baseline.hosting, current, seenNetworks(routed, checks, recorded));
	let since = baseline.since.toISOString();
	const known = recorded.find((move) => move.key === key);
	if (!change) {
		// The site stays where a move took it: a confirmed move is queued (once), an unconfirmed one looked at again.
		if (!known || recorded.at(-1)?.key !== key || !hostingIdentities(current)) return { recheck };
		if (known.content === "served") {
			await queueMoveReport(known, target.reportId);
			return { recheck };
		}
		change = { kind: known.kind, from: known.from, to: hostingNetwork(current) };
		since = known.since;
	} else if (known?.content === "served") {
		await queueMoveReport(known, target.reportId);
		return { recheck };
	}

	const host = urlHostname(new URL(target.url));
	const files = await (dependencies.proofFiles ?? kitProofFiles)({ submissionId: report.submissionId, host, reportId: target.reportId });
	let kitFiles = files.length ? await servedKitFiles(target.url, files, dependencies) : [];
	let matchedPages: NonNullable<HostMove["evidence"]["pageMatches"]> = [];
	let verifiedVia: HostMove["evidence"]["verifiedVia"];
	let content: MoveContent;

	if (kitFiles.length) {
		content = result.state === "online" ? "served" : "unknown";
	} else if (isUp(result.state) || result.state === "unreachable") {
		// Fast check without a browser: compare the check's own HTML body/template against the case's captured pages.
		const submission = report.submissionId !== null ? await SubmissionsEntity.get(report.submissionId) : undefined;
		const website = submission?.data.kind === "website" ? submission.data.website : undefined;
		const reference = await loadContentReference(target, website, report.submissionId, events, {
			...(dependencies.verify?.isShared ? { isShared: dependencies.verify.isShared } : {}),
			...(dependencies.verify?.loadPopularDomains ? { loadPopularDomains: dependencies.verify.loadPopularDomains } : {}),
		});
		const fetchPageHits = result.state === "online"
			? pageMatches(result.pageFingerprints, reference.served, result.finalUrl ?? target.url)
				.filter((match): match is { kind: "page_body" | "page_structure"; url: string; sha256: string } => match.kind === "page_body" || match.kind === "page_structure")
			: [];
		if (fetchPageHits.length) {
			matchedPages = fetchPageHits;
			verifiedVia = "fetch";
			content = "served";
		} else {
			// Cloaked hosts redirect datacenter IPs (e.g. 302 to the real brand site), drop datacenter TCP
			// (`ECONNRESET` -> `unreachable`), or serve decoys to plain fetches: verify via the browser/residential
			// path (`verifyReportedContent`) when the case has stored references.
			const verifyFn = dependencies.verifyContent ?? verifyReportedContent;
			const verification = await verifyFn(
				target,
				{ maxTier: "browser", record: false, ...(dependencies.signal ? { signal: dependencies.signal } : {}) },
				{ check: result, site: dependencies, ...dependencies.verify },
			);
			if (verification.verdict === "served") {
				kitFiles = verification.matches.filter((match) => match.kind === "kit_file").map(({ url, sha256 }) => ({ url, sha256 }));
				matchedPages = verification.matches
					.filter((match): match is { kind: "page_body" | "page_structure"; url: string; sha256: string } => match.kind === "page_body" || match.kind === "page_structure")
					.map(({ kind, url, sha256 }) => ({ kind, url, sha256 }));
				verifiedVia = verification.tier;
				content = "served";
			} else if (verification.verdict === "gone") {
				content = "gone";
			} else {
				const priorHits = result.state !== "online" ? priorMatchedPagesAtHost(checks, currentKey, reference.served, target.url) : [];
				if (priorHits.length) {
					matchedPages = priorHits;
					verifiedVia = "fetch";
					content = "served";
				} else {
					const hasReference = files.length > 0 || reference.served.length > 0 || reference.rendered.length > 0 || reference.kitFiles.length > 0;
					content = !hasReference ? "unknown"
						: result.state === "redirected" && verification.tier === "browser" ? "unknown"
						: files.length > 0 ? "gone" : "unknown";
				}
			}
		}
	} else {
		content = files.length ? "gone" : "unknown";
	}
	if (known && content === known.content) return { recheck };
	const certificate = target.url.startsWith("https:") && change.to.addresses[0]
		? await (dependencies.certificate ?? presentedCertificate)(change.to.addresses[0], host, CERTIFICATE_TIMEOUT_MS).catch(() => undefined)
		: undefined;
	const move: HostMove = {
		key,
		targetId: target.targetId.toString(),
		at: result.checkedAt.toISOString(),
		since,
		kind: change.kind,
		from: change.from,
		to: change.to,
		content,
		evidence: {
			url: target.url,
			state: result.state,
			httpStatus: result.httpStatus ?? null,
			// On a cross-domain redirect (e.g. cloaker 302 to the real brand), `current.server` belongs to the redirect target, not `change.to`.
			...(current.server && result.state !== "redirected" ? { server: current.server } : {}),
			...(certificate ? { certificate } : {}),
			kitFiles,
			...(matchedPages.length ? { pageMatches: matchedPages } : {}),
			...(verifiedVia ? { verifiedVia } : {}),
		},
	};
	await AbuseRepository.appendEvent({ reportId: target.reportId, targetId: target.targetId, ...(params.jobId === undefined ? {} : { jobId: params.jobId }), eventType: HOST_MOVED_EVENT, data: move });
	if (content === "served") await queueMoveReport(move, target.reportId);
	return { move, recheck };
}
