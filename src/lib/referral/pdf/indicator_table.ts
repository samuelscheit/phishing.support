import { indicatorScope, SCOPE_LABEL } from "../../campaign/display";
import type { Dossier, DossierIndicator } from "../dossier";
import { indicatorKey, indicatorSources } from "../observations";
import { describeIndicator } from "../render";
import type { DossierPdfBuilder, TableCellInput } from "./layout";
import { COLORS } from "./theme";
import { indicatorCategoryLabel, truncateText, utcCompact } from "./types";

/** The same evidence assessment in the letter and annex. The annex also identifies each source case. */
export function drawIndicatorTable(builder: DossierPdfBuilder, indicators: readonly DossierIndicator[], annex?: Dossier) {
	const sources = annex ? indicatorSources(annex.sites) : undefined;
	const sites = new Map(annex?.sites.map((site) => [site.url, site.host]));
	builder.drawTable({
		compact: Boolean(annex),
		columns: [
			{ header: "Art des Merkmals", width: 106 },
			{ header: "Befund", width: annex ? 261 : 326 },
			{ header: annex ? "Seiten und Fundstellen" : "Seiten", width: annex ? 140 : 75 },
		],
		emptyMessage: "Für diese Websites sind keine auswertbaren technischen Merkmale erfasst.",
		rows: indicators.map((indicator): TableCellInput[] => {
			const scope = indicatorScope(indicator);
			const observations = sources?.get(indicatorKey(indicator)) ?? [];
			const references = observations.length
				? observations.slice(0, 4).map((source) => `${source.key}\n${utcCompact(source.caseCreatedAt)}`)
				: indicator.sites.slice(0, 4).map((url) => truncateText(sites.get(url) ?? url, 30));
			const remaining = (observations.length || indicator.sites.length) - references.length;
			if (remaining > 0) references.push(`+${remaining} weitere im Archiv`);
			return [
				{
					badge: { label: SCOPE_LABEL[scope].de, tone: scope === "direct" ? "blue" : "slate" },
					text: indicatorCategoryLabel(indicator.kind),
					font: "bold",
					size: 7.3,
				},
				{
					text: describeIndicator(indicator),
					size: 7.7,
					...(annex ? { subtext: indicator.value, subFont: "mono" as const, subSize: 6.3, subColor: COLORS.navyMid } : {}),
				},
				{
					text: `${indicator.sites.length} ${indicator.sites.length === 1 ? "Seite" : "Seiten"}`,
					font: "bold",
					size: 7.5,
					...(annex ? { subtext: references.join("\n"), subFont: "mono" as const, subSize: 6.2 } : {}),
				},
			];
		}),
	});
}
