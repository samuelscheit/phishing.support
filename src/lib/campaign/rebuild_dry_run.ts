import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { blobDirectory, readBlobsOnlyFrom } from "../db/blobs";
import type { LinkDependencies } from "./link";
import { previewRebuild } from "./rebuild_preview";
import { CampaignRepository } from "./repository";

export type RebuildDryRunOptions = {
	/** The database to judge: a SQLite file, never written. */
	source: string;
	/** Where its rows' blobs are (captures, page texts): the app database's blob directory, read and never written. */
	blobs: string;
	json?: boolean;
	print?: (line: string) => void;
	/** Tests replace the network lookups (Tranco, jsDelivr). */
	dependencies?: Omit<LinkDependencies, "groupingOnly">;
};

/**
 * Show what rebuilding every campaign with the current rules would change,
 * without changing anything: the database is copied (`VACUUM INTO`) to a
 * temporary directory, blobs are read from the original's blob directory
 * (writing one fails), every confirmed site is linked again on the copy
 * through the link jobs' own path (`previewRebuild`), and every campaign
 * whose sites end up grouped differently is listed. Returns the exit code:
 * 0 when every site was linked, 1 when any failed (the result is then
 * incomplete and says so first), 2 for unusable input.
 *
 * Must run in a process of its own: it points this process's database
 * (`DB_FILE_NAME`) at the copy.
 */
export async function runRebuildDryRun(options: RebuildDryRunOptions): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const source = resolve(options.source);
	const blobs = resolve(options.blobs);
	if (!existsSync(source)) {
		print(`The database ${source} does not exist.`);
		return 2;
	}
	if (!existsSync(blobs)) {
		print(`The blob directory ${blobs} does not exist; pass the app database's (--blobs <dir>, default: blobs/ next to $DB_FILE_NAME).`);
		return 2;
	}
	const directory = mkdtempSync(join(tmpdir(), "campaign-rebuild-"));
	try {
		const copy = join(directory, "database.sqlite");
		const original = new Database(source, { readonly: true });
		try {
			original.run(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
		} finally {
			original.close();
		}
		readBlobsOnlyFrom(blobs);
		process.env.DB_FILE_NAME = copy;

		// A kit file host never checked for being a platform is taken as none: urlscan's quota is left alone.
		const uncheckedHosts = new Set<string>();
		const preview = await previewRebuild({
			isPlatformHost: async (host) => {
				const cached = await CampaignRepository.getKitHostCheck(host);
				if (!cached) uncheckedHosts.add(host);
				return cached?.platform ?? false;
			},
			...options.dependencies,
		});

		const incomplete = preview.failed.length > 0;
		if (options.json) {
			print(JSON.stringify({ complete: !incomplete, ...preview, uncheckedPlatformHosts: [...uncheckedHosts] }, null, 2));
			return incomplete ? 1 : 0;
		}
		if (incomplete) print(`INCOMPLETE: ${preview.failed.length} of ${preview.sites} sites failed to link, so what follows is not what a rebuild would do. Failures are listed at the end.`);
		print(`${preview.sites} confirmed sites linked again; campaigns with two or more sites: ${preview.groupedBefore} before, ${preview.groupedAfter} after.`);
		print(`${preview.changed.length} campaigns would change.`);
		const lost = Object.entries(preview.lostLinks);
		print(`Indicators that tied two or more sites and no longer do: ${lost.length ? lost.map(([kind, count]) => `${count} ${kind}`).join(", ") : "none"}.`);
		for (const change of preview.changed) {
			print(`\nCampaign ${change.campaignId} (${change.sites.length} sites: ${change.sites.join(", ")})`);
			for (const part of change.becomes) print(`  → ${part.campaignId}: ${part.sites.join(", ")}`);
			for (const indicator of change.unlinked) print(`  no longer links: ${indicator.kind} ${indicator.value}${indicator.file ? ` ${indicator.file}` : ""}${indicator.thirdParty ? ` (${indicator.thirdParty})` : ""}`);
		}
		if (uncheckedHosts.size) print(`\nKit file hosts never checked for being a platform, taken as none: ${[...uncheckedHosts].join(", ")}`);
		if (incomplete) {
			print(`\n${preview.failed.length} sites failed to link:`);
			for (const failure of preview.failed) print(`  ${failure.site} (${failure.member}): ${failure.error}`);
		}
		return incomplete ? 1 : 0;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** The blob directory of the app's database (`DB_FILE_NAME`), else of `source`. */
export function defaultBlobDirectory(source: string): string {
	return blobDirectory(resolve(process.env.DB_FILE_NAME || source))!;
}
