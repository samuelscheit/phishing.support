import { queueRecentCampaignBrandReports } from "@/lib/brand_report/job";
import { BrandDirectoryError, getBrandOwner, saveBrandOwner } from "@/lib/brand_report/directory";
import { operatorHandler } from "@/lib/http/operator_handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Add or replace a brand directory entry as the operator. The entry is
 * validated and logged by `saveBrandOwner`; the recent campaigns then
 * check their brands again, so a new or corrected channel is used at once.
 */
export async function POST(request: Request) {
	return operatorHandler(request, async () => {
		const body = await request.json().catch(() => undefined) as { entry?: unknown; reason?: unknown; create?: unknown } | undefined;
		if (!body || typeof body.entry !== "object" || body.entry === null) return Response.json({ error: "Invalid request." }, { status: 400 });
		const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 200) : "edited by the operator";
		// "Add brand" never replaces an entry that has the same id.
		const id = (body.entry as { id?: unknown }).id;
		if (body.create === true && typeof id === "string" && await getBrandOwner(id)) throw new BrandDirectoryError(`An entry ${id} exists already; edit it instead.`);
		const owner = await saveBrandOwner(body.entry as Parameters<typeof saveBrandOwner>[0], "operator", reason);
		await queueRecentCampaignBrandReports();
		return Response.json({ id: owner.id }, { status: 201 });
	});
}
