import { releaseLock, tryAcquireLock } from "../../persistence/locks";
import { ProviderSubmissionRetryLaterError, type ProviderSubmissionContext, type ProviderSubmissionPreflight } from "../submission_contracts";

/** Leases on a shared resource, across workers and processes (`abuse_locks`). */
export type Leases = {
	tryAcquire(key: string, owner: string, leaseMs: number): Promise<boolean>;
	release(key: string, owner: string): Promise<void>;
};

export const databaseLeases: Leases = { tryAcquire: tryAcquireLock, release: releaseLock };

/**
 * A resource one submission at a time may use, from its preflight until its
 * request is made: the mailbox a provider sends its codes to
 * (`codeMailbox`), which answers a second request with a cooldown or
 * voids the first code.
 */
export type ExclusiveResource = {
	key: string;
	/** Named in the wait's message: "another submission holds <describe>". */
	describe: string;
	/** Outlives the job's deadline, so a crashed holder frees it on its own. */
	leaseMs: number;
	/** When a job that found it held tries again. */
	retryAfterMs: number;
};

/** Who holds a resource for a submission: its run (a retry resumes it, the same holder), else its route. */
export function holderOf(context: Pick<ProviderSubmissionContext, "routeId" | "runId">): string {
	return context.runId === undefined ? `route:${context.routeId.toString()}` : `run:${context.runId.toString()}`;
}

/**
 * Take `resource` for `holder`, or wait for it like for a provider's limit
 * (`ProviderSubmissionRetryLaterError`): the job spends none of its attempts.
 * Returns its release, which never throws.
 */
export async function acquireExclusive(resource: ExclusiveResource, holder: string, leases: Leases = databaseLeases): Promise<() => Promise<void>> {
	if (!(await leases.tryAcquire(resource.key, holder, resource.leaseMs))) {
		throw new ProviderSubmissionRetryLaterError(`Another submission holds ${resource.describe}; this one waits for it.`, resource.retryAfterMs);
	}
	return () => leases.release(resource.key, holder).catch((error: unknown) => console.warn(`Releasing ${resource.key} failed:`, error));
}

/**
 * Run a preflight holding `resource` and keep it until the executor disposes
 * the preflight, after the irreversible request. Held by another submission,
 * the job waits before it opens anything. A failed preflight frees it at once.
 */
export async function withExclusive(
	resource: ExclusiveResource,
	context: Pick<ProviderSubmissionContext, "routeId" | "runId">,
	prepare: () => Promise<ProviderSubmissionPreflight>,
	leases: Leases = databaseLeases,
): Promise<ProviderSubmissionPreflight> {
	const release = await acquireExclusive(resource, holderOf(context), leases);
	let prepared: ProviderSubmissionPreflight;
	try {
		prepared = await prepare();
	} catch (error) {
		await release();
		throw error;
	}
	return {
		state: prepared.state,
		dispose: async () => {
			try {
				await prepared.dispose?.();
			} finally {
				await release();
			}
		},
	};
}
