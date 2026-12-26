import { INDICATOR_LABELS, indicatorScope } from "../campaign/display";
import { siteOf } from "../campaign/members";
import type { Locale } from "../i18n/locale";
import type { Dossier, DossierIndicator } from "./dossier";

/**
 * Find one documented two-hop connection without building all pairs of sites.
 * Try sites from fewest shared indicators upward, skipping any whose direct
 * matches already cover every linked site. Expand each match once.
 */
function indirectExample(indicators: readonly DossierIndicator[]) {
	const bySite = new Map<string, DossierIndicator[]>();
	for (const item of indicators) {
		if (indicatorScope(item) !== "direct") continue;
		for (const url of item.sites) {
			const list = bySite.get(url);
			if (list) list.push(item);
			else bySite.set(url, [item]);
		}
	}
	const candidates = [...bySite.entries()].sort(([, a], [, b]) => a.length - b.length);
	for (const [start, first] of candidates) {
		const direct = new Set(first.flatMap((indicator) => indicator.sites));
		if (direct.size === bySite.size) continue;
		const visited = new Set(first);
		for (const left of first) {
			for (const via of left.sites) {
				for (const right of bySite.get(via) ?? []) {
					if (visited.has(right)) continue;
					visited.add(right);
					const end = right.sites.find((url) => !direct.has(url));
					if (end) return { start, via, end, left: left.kind, right: right.kind };
				}
			}
		}
	}
}

/** Explain what was observed and what it can establish, using the same evidence in every output. */
export function connectionText(dossier: Pick<Dossier, "sites" | "indicators">, language: Locale): string {
	const de = language === "de";
	if (dossier.sites.length < 2) return de
		? "Es liegt nur eine Website vor. Die Merkmale beschreiben diese Website."
		: "This record covers one site. Its indicators describe that site alone.";
	const explanation = de
		? "Ein gemeinsames Konto kann auf denselben Empfänger hindeuten. Eine Seitenvorlage kann kopiert werden. Eine Server-IP allein verbindet keine Websites. Die Übereinstimmungen sind Ermittlungsansätze. Eine gemeinsame Kontrolle ist damit nicht belegt."
		: "A shared account can point to the same recipient. A page template can be copied. A server IP alone does not link sites. These matches are leads and do not establish common control.";
	const example = indirectExample(dossier.indicators);
	if (!example) return explanation;
	const [a, b, c] = [example.start, example.via, example.end].map(siteOf);
	if (!a || !b || !c || a === c) return explanation;
	const left = INDICATOR_LABELS[example.left][language];
	const right = INDICATOR_LABELS[example.right][language];
	const path = de
		? `${a} und ${c} sind über ${b} mittelbar verbunden. Der erste direkte Treffer betrifft „${left}“, der zweite „${right}“.`
		: `${a} and ${c} are connected indirectly through ${b}. The first direct match is “${left}” and the second is “${right}”.`;
	return `${path} ${explanation}`;
}
