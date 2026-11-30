import { fetchNetcraftSubmissionState } from "./api";
import type { ProviderCorrespondence } from "../submission_contracts";
import { type FetchLike } from "../../../http/fetch";

/** Netcraft answers only through the submission's state; it sends no messages of its own here. */
export async function fetchNetcraftCorrespondence(
	context: { confirmationId: string; signal?: AbortSignal },
	dependencies: { fetch?: FetchLike } = {},
): Promise<ProviderCorrespondence> {
	const status = await fetchNetcraftSubmissionState({ uuid: context.confirmationId, ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) });
	return { messages: [], status: { state: status.state.toLowerCase() }, final: !status.pending };
}
