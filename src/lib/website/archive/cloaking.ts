import { residentialExitCountry, type FabricEgress } from "../../browser/fabric";
import { normalizeCountryCode } from "../../http/reporter_headers";
import { siteOf } from "../../network/registered_domain";
import { andList } from "../../util/text";
import { websiteSiteName } from "../info/site";
import { WEBSITE_DEVICE_LABEL, type WebsiteCloakedDestination, type WebsiteCloaking, type WebsiteDevice, type WebsiteNavigationHop } from "../types";
import type { WebsiteArchiveResult } from "./types";

const GEO_QUERY_PARAMS = ["r_countrycode", "country_code", "country", "geo"] as const;

/**
 * The ISO-3166 alpha-2 country to pin Tor exits to when the operator's single
 * residential exit (default `DE`) is in another country and gets decoyed or is
 * unavailable. Reads `reporterCountry` first, then common URL geo parameters
 * (e.g. `r_countrycode=PL`); returns undefined when unknown or identical to the
 * residential exit's country.
 */
export function targetCountryForGeoTor(
	url: string,
	reporterCountry: string | undefined,
	residentialCountry = residentialExitCountry(),
): string | undefined {
	let target = normalizeCountryCode(reporterCountry);
	if (!target) {
		try {
			const params = new URL(url).searchParams;
			for (const name of GEO_QUERY_PARAMS) {
				target = normalizeCountryCode(params.get(name));
				if (target) break;
			}
		} catch {
			// Ignore unparseable URLs.
		}
	}
	if (!target || target === residentialCountry) return undefined;
	return target;
}

/**
 * Egress routes tried for a live capture, in order; the first that reaches the
 * page is kept. Cloakers answer Tor and datacenter visitors with a decoy (an
 * error page, a redirect to an unrelated site, even another page on the same
 * host), so the operator's residential exit, which sees what a victim sees, goes
 * first. When it is unavailable, Tor keeps the reporting server's address away
 * from attacker infrastructure; Tor exits are widely blocked, so a page that is
 * unreachable over Tor is tried from the server's own direct exit last.
 */
export const WEBSITE_CAPTURE_EGRESS: readonly FabricEgress[] = ["residential", "phishing", "reporting"];

function siteOfUrl(url: string): string {
	return siteOf(new URL(url).hostname).site;
}

/**
 * The site a capture's submitted page sent the visitor to by script or
 * meta-refresh, or undefined when the capture stayed on that site or followed
 * only HTTP redirects (the submitted host's declared destination).
 */
export function scriptDestinationSite(archive: WebsiteArchiveResult): string | undefined {
	// The page that ran the script or meta-refresh is the one that answered with
	// a document instead of an HTTP redirect. Short links reach a cloaker through
	// HTTP redirects of their own, which say nothing about where its script sends
	// this visitor. A TDS that bounces through same-site meta-refresh hops
	// (/proceed2 -> /gg/<rand> -> /campaign) and then 302s to a benign decoy
	// (production cases 386572393528692764 et al.) also leaves that hop's site
	// for a different final destination.
	const destination = siteOfUrl(archive.url);
	const scripted = archive.navigationHops.find((hop) => {
		if (!hop.redirectTo || isHttpRedirect(hop.status) || hop.visitorStep) return false;
		const hopSite = siteOfUrl(hop.url);
		return siteOfUrl(hop.redirectTo) !== hopSite || hopSite !== destination;
	});
	return scripted ? destination : undefined;
}

function isHttpRedirect(status: number | null): boolean {
	return status !== null && status >= 300 && status < 400;
}

/** What a case says when its capture holds only a decoy: nothing is judged or reported from it. */
export function cloakingSuspectedInfo(cloaking: WebsiteCloaking): string {
	return `Cloaking suspected: ${cloaking.detail}. No verdict or report was made; retry to visit the site again.`;
}

/**
 * A page whose script sent the residential exit to another site, and a chain
 * that then shows nothing reportable, is a cloaker that picks a harmless decoy
 * for every visitor (docusign.alt3-doc3ea7-v2.sbs sends each one to a random
 * news front page), not where it leads its real victims: the decoy becomes an
 * unresolved cloaking, so a retry visits the site again.
 */
export function harmlessScriptedDestination(cloaking: WebsiteCloaking): WebsiteCloaking {
	return { outcome: "unresolved", detail: `${cloaking.detail}, which shows nothing reportable` };
}

/** A later walk of a chain that a site sent elsewhere: the device it presented and where the site sent it. */
export type TurnedAwayWalk = { device: WebsiteDevice; sentTo: string };

/**
 * The walks after an earlier one that `site` sent elsewhere, though the
 * earlier walk was shown its page: server-side OS or device cloaking, whose
 * decoy for the browsers it does not target is often the imitated brand's own
 * site (tryalcove.net showed macOS its ClickFix clone and sent Windows and
 * iPhone to tryalcove.com, case 393547719228002371). `from` is the hop the
 * earlier walk ended on, where the next walk was opened again; each walk
 * begins after a hop opened again (`revisit`). A walk was turned away when it
 * reached the site only through redirects (HTTP or script), was never shown a
 * page there, and the last of them left the site.
 */
export function turnedAwayWalks(chain: readonly WebsiteNavigationHop[], from: number, site: string): TurnedAwayWalk[] {
	const walks: Array<{ device: WebsiteDevice | undefined; hops: WebsiteNavigationHop[] }> = [];
	for (const hop of chain) {
		if (hop.index < from) continue;
		if (hop.index > from) walks.at(-1)?.hops.push(hop);
		// The hop a walk ended on opens the next one, as the device it names; a network revisit keeps the device.
		if (hop.revisit) walks.push({ device: "device" in hop.revisit ? hop.revisit.device : walks.at(-1)?.device, hops: [] });
	}
	return walks.flatMap(({ device, hops }) => {
		const onSite = hops.filter((hop) => websiteSiteName(hop.url) === site);
		const last = onSite.at(-1);
		if (!device || !last?.redirectTo || websiteSiteName(last.redirectTo) === site) return [];
		if (onSite.some((hop) => !hop.redirectTo || hop.revisit || hop.visitorStep)) return [];
		return [{ device, sentTo: last.redirectTo }];
	});
}

/**
 * The unresolved cloaking of a page a site showed one browser while it sent
 * the browsers of later walks elsewhere, when no walk found anything
 * reportable: the page is the site's own, not a verdict on it.
 */
export function deviceCloaking(page: string, shownTo: string, turnedAway: readonly TurnedAwayWalk[]): WebsiteCloaking {
	const sent = [...new Set(turnedAway.map(({ sentTo }) => sentTo))].map((sentTo) => {
		const devices = new Set(turnedAway.filter((walk) => walk.sentTo === sentTo).map(({ device }) => WEBSITE_DEVICE_LABEL[device]));
		return `${andList([...devices])} to ${sentTo}`;
	});
	return { outcome: "unresolved", detail: `${new URL(page).hostname} showed ${shownTo} its page ${page} but sent ${andList(sent)} (OS/device cloaking), and that page shows nothing reportable by itself` };
}

/** What the case says when every network was turned away by the flow's destination. */
export function cloakedDestinationInfo(cloaked: WebsiteCloakedDestination): string {
	const untried = cloaked.notTried.length ? ` ${cloaked.notTried.map(({ network, reason }) => `The ${network} could not be tried: ${reason}.`).join(" ")}` : "";
	return `The site's flow leads to ${cloaked.host}, which answered every network we tried (${cloaked.answered.join(", ")}) with an empty response and sent the visit back; no report was created.${untried}`;
}


/**
 * The other site a visit's flow was sent to, when that site only answered
 * with nothing (a 204, or a page of any status that moves on at once by
 * script, never shown or acted on) and the visitor ended
 * up back on the submitted site, or on that empty answer. That is how a
 * traffic distribution system turns away a visitor it filters out. Ordinary
 * redirects, destinations that show a page (also one the visitor acted on and
 * left, back through the submitted tracker), and requests inside a page (they
 * are not navigation hops) are none of this.
 */
export function cloakedDestination(hops: readonly WebsiteNavigationHop[], submittedUrl: string): { host: string; site: string } | undefined {
	const submitted = siteOfUrl(submittedUrl);
	const empty = (hop: WebsiteNavigationHop) => !hop.contentCaptured && !hop.visitorStep && hop.status !== null && (hop.status === 204 || (hop.redirectTo !== undefined && !isHttpRedirect(hop.status)));
	for (const [position, hop] of hops.entries()) {
		if (siteOfUrl(hop.url) === submitted || !empty(hop)) continue;
		const cameFrom = hops[position - 1];
		if (!cameFrom || siteOfUrl(cameFrom.url) !== submitted) continue;
		const back = hop.redirectTo ?? hops[position + 1]?.url;
		if (back === undefined ? hop.status === 204 : siteOfUrl(back) === submitted) return { host: hop.hostname, site: siteOfUrl(hop.url) };
	}
	return undefined;
}
