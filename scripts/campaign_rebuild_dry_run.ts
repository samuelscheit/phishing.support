/**
 * Show what rebuilding every campaign with the current rules would change,
 * without changing anything: the database is copied (`VACUUM INTO`) to a
 * temporary directory that reads the original's blob store, every confirmed
 * site is linked again there exactly as the rules sweep's link jobs do it,
 * and every campaign whose sites end up grouped differently is listed with
 * the indicators that stopped tying them.
 *
 * Read-only towards the original. Network: Tranco's top list and jsDelivr
 * for kit hashes not checked before (both read-only); a kit file host never
 * checked for being a platform is taken as none (urlscan's quota is left
 * alone) and counted in the output.
 *
 * Run inside the app container (after deploying the rules it should judge):
 *   docker exec -i -w /app <container> bun scripts/campaign_rebuild_dry_run.ts [database file, default $DB_FILE_NAME] [--json]
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const json = args.includes("--json");
const source = args.find((arg) => !arg.startsWith("--")) ?? process.env.DB_FILE_NAME;
if (!source || !existsSync(source)) {
	console.error("Usage: bun scripts/campaign_rebuild_dry_run.ts [database file, default $DB_FILE_NAME] [--json]");
	process.exit(2);
}

const directory = mkdtempSync(join(tmpdir(), "campaign-rebuild-"));
try {
	const copy = join(directory, "database.sqlite");
	const original = new Database(resolve(source), { readonly: true });
	original.run(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
	original.close();
	const blobs = join(dirname(resolve(source)), "blobs");
	if (existsSync(blobs)) symlinkSync(blobs, join(directory, "blobs"));
	process.env.DB_FILE_NAME = copy;

	const { CampaignRepository } = await import("../src/lib/campaign/repository");
	const { previewRebuild } = await import("../src/lib/campaign/rebuild_preview");
	const uncheckedHosts = new Set<string>();
	const preview = await previewRebuild({
		isPlatformHost: async (host) => {
			const cached = await CampaignRepository.getKitHostCheck(host);
			if (!cached) uncheckedHosts.add(host);
			return cached?.platform ?? false;
		},
	});

	if (json) {
		console.log(JSON.stringify({ ...preview, uncheckedPlatformHosts: [...uncheckedHosts] }, null, 2));
	} else {
		console.log(`${preview.sites} confirmed sites linked again; campaigns with two or more sites: ${preview.groupedBefore} before, ${preview.groupedAfter} after.`);
		console.log(`${preview.changed.length} campaigns would change.`);
		const lost = Object.entries(preview.lostLinks);
		console.log(`Indicators that tied two or more sites and no longer do: ${lost.length ? lost.map(([kind, count]) => `${count} ${kind}`).join(", ") : "none"}.`);
		for (const change of preview.changed) {
			console.log(`\nCampaign ${change.campaignId} (${change.sites.length} sites: ${change.sites.join(", ")})`);
			for (const part of change.becomes) console.log(`  → ${part.campaignId}: ${part.sites.join(", ")}`);
			for (const indicator of change.unlinked) console.log(`  no longer links: ${indicator.kind} ${indicator.value}${indicator.file ? ` ${indicator.file}` : ""}${indicator.thirdParty ? ` (${indicator.thirdParty})` : ""}`);
		}
		for (const failure of preview.failed) console.log(`\nFailed to link ${failure.site} (${failure.member}): ${failure.error}`);
		if (uncheckedHosts.size) console.log(`\nKit file hosts never checked for being a platform, taken as none: ${[...uncheckedHosts].join(", ")}`);
	}
} finally {
	rmSync(directory, { recursive: true, force: true });
}
