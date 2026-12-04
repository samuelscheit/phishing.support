import { gitHubErrorReportingConfigFromEnv } from "./github_issues";
import {
	createProductionErrorReporter,
	type ProductionErrorInput,
	type ProductionErrorReporter,
} from "./reporter";

export type { ProductionErrorSource } from "./fingerprint";
export type { ProductionErrorInput, ProductionErrorReporter } from "./reporter";
export { createProductionErrorReporter } from "./reporter";
export {
	createGitHubIssueClient,
	gitHubErrorReportingConfigFromEnv,
	parseIncidentMetadata,
	renderIssueBody,
	renderIssueLabels,
	renderIssueTitle,
	renderReopenComment,
} from "./github_issues";
export { computeErrorFingerprint, extractAppStackFrames, normalizeErrorText, sanitizeContext } from "./fingerprint";

const GLOBAL_KEY = "__phishing_reporter_prod_error_reporter__";

type GlobalWithReporter = typeof globalThis & {
	[GLOBAL_KEY]?: { key: string; reporter: ProductionErrorReporter | null };
};

function configKey(): string {
	return [
		process.env.GITHUB_ERROR_REPORTING_ENABLED ?? "",
		process.env.NODE_ENV ?? "",
		process.env.BUN_ENV ?? "",
		process.env.GITHUB_ERROR_REPORTING_REPO ?? "",
		process.env.GITHUB_ERROR_REPORTING_TOKEN ? "set" : "",
		process.env.GITHUB_ERROR_REPORTING_LABELS ?? "",
		process.env.GITHUB_ERROR_REPORTING_MAX_NEW_PER_HOUR ?? "",
		process.env.GITHUB_ERROR_REPORTING_UPDATE_COOLDOWN_MS ?? "",
	].join("|");
}

/**
 * Shared singleton across Next.js instrumentation and custom server/worker
 * modules (via `globalThis` so bundled Next.js routes and `src/server.ts` share
 * one in-memory dedupe cache).
 */
function activeReporter(): ProductionErrorReporter | null {
	const store = globalThis as GlobalWithReporter;
	const key = configKey();
	if (store[GLOBAL_KEY]?.key === key) return store[GLOBAL_KEY]!.reporter;
	const config = gitHubErrorReportingConfigFromEnv();
	const reporter = config ? createProductionErrorReporter(config) : null;
	store[GLOBAL_KEY] = { key, reporter };
	return reporter;
}

/** Report a production error to deduplicated GitHub issues (no-op when unconfigured or in tests). */
export function reportProductionError(input: ProductionErrorInput): Promise<void> {
	const reporter = activeReporter();
	if (!reporter) return Promise.resolve();
	return reporter.report(input);
}

/** Flush in-flight / pending GitHub error syncs during shutdown or fatal crashes. */
export async function flushProductionErrors(timeoutMs = 3_000): Promise<void> {
	const reporter = activeReporter();
	if (!reporter) return;
	await reporter.flush(timeoutMs);
}

/** Stop trailing timers and clear the singleton reporter. */
export function stopProductionErrorReporter(): void {
	const store = globalThis as GlobalWithReporter;
	store[GLOBAL_KEY]?.reporter?.dispose();
	delete store[GLOBAL_KEY];
}
