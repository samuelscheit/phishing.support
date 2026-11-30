import type { Basis } from "@/app/campaigns/[id]/copy";
import type { PublicCampaignVisitor } from "@/lib/campaign/public_view";
import { fieldKinds, sortKinds, type VisitorKind } from "@/lib/campaign/kinds";
import { hostOf } from "@/lib/network/url";
import { describeDataEntryField } from "@/lib/website/types";
import type { ConfirmedSite } from "./helpers";

/**
 * Derives the `WhatToDo` visitor model and basis for a single reported
 * submission from its confirmed sites, so `/submissions/[id]` can render
 * the exact same interactive `WhatToDo` card as `/campaigns/[id]`.
 */
export function submissionVisitor(sites: readonly ConfirmedSite[]): { visitor: PublicCampaignVisitor; basis: Basis } {
	const firstBrand = sites.find((s) => s.assessment.impersonatedBrand?.officialUrl)?.assessment.impersonatedBrand;
	const brand = firstBrand
		? {
				name: firstBrand.name,
				officialUrl: firstBrand.officialUrl,
				domain: hostOf(firstBrand.officialUrl) || firstBrand.officialUrl,
				links: {},
			}
		: undefined;

	const kinds = new Set<VisitorKind>();
	for (const { assessment } of sites) {
		for (const field of assessment.collectionFields ?? []) {
			for (const kind of fieldKinds(describeDataEntryField(field))) kinds.add(kind);
		}
	}

	const basis: Basis = kinds.has("payment") || kinds.has("card")
		? "payment"
		: kinds.has("password") || kinds.has("email")
			? "credentials"
			: "other";
	const sorted = kinds.size ? sortKinds(kinds) : (["email", "password"] as VisitorKind[]);
	return {
		visitor: { ...(brand ? { brand } : {}), kinds: sorted },
		basis,
	};
}
