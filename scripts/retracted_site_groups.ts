/**
 * The site groups blocked from being reported because a case that reported
 * them was retracted as a false positive, and lifting one.
 *
 * Run inside the app container:
 *   docker exec -i -w /app <container> bun scripts/retracted_site_groups.ts list
 *   docker exec -i -w /app <container> bun scripts/retracted_site_groups.ts lift <site group>
 */
import { liftRetractedSiteGroup, listRetractedSiteGroups } from "../src/lib/abuse/persistence/retraction";

const [command, siteGroup] = Bun.argv.slice(2);
if (command === "list") {
	console.log(JSON.stringify((await listRetractedSiteGroups()).map((block) => ({ ...block, submissionId: block.submissionId.toString() })), null, 2));
} else if (command === "lift" && siteGroup) {
	const lifted = await liftRetractedSiteGroup(siteGroup);
	console.log(lifted ? `Lifted the block on ${siteGroup}.` : `${siteGroup} is not blocked.`);
	if (!lifted) process.exitCode = 1;
} else {
	console.error("Usage: bun scripts/retracted_site_groups.ts list | lift <site group>");
	process.exitCode = 2;
}
