import { AbuseRepository } from "../../repository";
import { GOOGLE_CLOUD_PROVIDER } from "./definition";

/**
 * Failures of the provider before it watched the form's own request, each of
 * which provably sent nothing, with why:
 *
 * - The resend's wait (2026-12-04/05). A checkbox Fabric passed only with its
 *   token fallback left the image challenge open; its page-wide overlay took
 *   the resend's click, and the form sent no request. Every such run failed
 *   124-190 s after its marker, while the first click's wait ends within 60 s
 *   of it: the first answer, `REQUIRED_RECAPTCHA`, had been read, so Google
 *   created no case. The provider now words a timed-out answer differently,
 *   so no later run fails with exactly this.
 * - Puppeteer found no clickable point for Submit (2026-11-29) and threw
 *   before it dispatched any input.
 */
export const GOOGLE_CLOUD_NEVER_SENT_FAILURES = [
	{
		failure: "Google Cloud abuse form sent no readable answer: Timed out after waiting 60000ms",
		reason: "the resend's click hit the open reCAPTCHA challenge's overlay; the form sent no request",
	},
	{
		failure: "Node is either not clickable or not an Element",
		reason: "Puppeteer found no clickable point for Submit and dispatched no click",
	},
] as const;

/**
 * One-off: return the Google Cloud routes stranded as "maybe filed" by a
 * failure that provably sent nothing to the queue; their retry files them.
 * Any other unresolved route stays as it is.
 */
export async function requeueGoogleCloudRunsThatSentNothing(): Promise<bigint[]> {
	const requeued: bigint[] = [];
	for (const { failure, reason } of GOOGLE_CLOUD_NEVER_SENT_FAILURES) {
		requeued.push(...await AbuseRepository.requeueNeverSentProviderRuns({ providerRegistryKey: GOOGLE_CLOUD_PROVIDER.key, neverSentFailure: failure, reason }));
	}
	return requeued;
}
