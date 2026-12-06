import { requeueNeverSentRunsRefusedForTheirPin } from "../../persistence/failed_submission_requeue";
import { GOOGLE_CLOUD_PROVIDER } from "./definition";

/**
 * One-off, run once after its deploy, then delete. The #19 repair requeued
 * nine Google Cloud runs whose resend provably sent nothing, but left their
 * routes pinned to the definition they were created under: the executor
 * refused the eight pinned to 2026-11-22.1 (`provider_definition_pin_mismatch`)
 * and parked them in `needs_human`, their runs still `starting`. Each is pinned
 * to the current definition and requeued; its run files the report once.
 *
 *     docker exec -w /app <phishingsupport-frontend> bun -e 'const m = await import("/app/src/lib/abuse/providers/google_cloud/requeue_never_sent.ts"); console.log((await m.requeueGoogleCloudRunsRefusedForTheirPin()).map(String))'
 */
export function requeueGoogleCloudRunsRefusedForTheirPin(): Promise<bigint[]> {
	return requeueNeverSentRunsRefusedForTheirPin({ provider: GOOGLE_CLOUD_PROVIDER, reason: "google_cloud_never_sent_repinned" });
}
