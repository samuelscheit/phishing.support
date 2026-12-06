import { listBrandOwnerChanges, loadDirectory } from "@/lib/brand_report/directory";
import { listDiscoveries } from "@/lib/brand_report/discovery";
import { BrandsClient, type BrandDirectoryView } from "./BrandsClient";

export const dynamic = "force-dynamic";

/** The brand directory: every brand owner and how it takes reports, its history, and what discovery is looking for. */
export default async function BrandsPage() {
	const [directory, changes, discoveries] = await Promise.all([loadDirectory(), listBrandOwnerChanges(), listDiscoveries()]);
	const view: BrandDirectoryView = {
		owners: directory.owners.map((owner) => ({
			id: owner.id,
			name: owner.name,
			domains: owner.domains,
			domainPattern: owner.domainPattern,
			channel: owner.channel,
			confidence: owner.confidence,
			source: owner.source,
			quote: owner.quote,
			checkedAt: owner.checkedAt.toISOString(),
			addedBy: owner.addedBy,
			transferBasis: owner.transferBasis,
			enabled: owner.enabled,
		})),
		changes: changes.slice(-100).reverse().map((change) => ({ id: change.id.toString(), ownerId: change.ownerId, actor: change.actor, reason: change.reason, createdAt: change.createdAt.toISOString() })),
		discoveries: discoveries
			.filter((discovery) => discovery.status !== "found")
			.sort((a, b) => b.checkedAt.getTime() - a.checkedAt.getTime())
			.map((discovery) => ({
				domain: discovery.domain,
				brandName: discovery.brandName,
				status: discovery.status,
				checkedAt: discovery.checkedAt.toISOString(),
				...(discovery.nextAttemptAt ? { nextAttemptAt: discovery.nextAttemptAt.toISOString() } : {}),
				...(discovery.rejection ? { rejection: discovery.rejection } : {}),
			})),
	};
	return <BrandsClient view={view} />;
}
