import { hostname } from "node:os";

import { normalizeErrorText, type ProductionErrorSource } from "./fingerprint";

export type GitHubErrorReportingConfig = {
	token: string;
	/** `owner/repo` target repository. */
	repo: string;
	labels: readonly string[];
	maxNewIssuesPerHour: number;
	updateCooldownMs: number;
	apiBaseUrl: string;
	requestTimeoutMs: number;
};

export type IncidentSnapshot = {
	fingerprint: string;
	source: ProductionErrorSource;
	category: string;
	providerKey?: string;
	routePath?: string;
	jobType?: string;
	errorName: string;
	message: string;
	stack?: string;
	context: Record<string, unknown>;
	totalCount: number;
	firstSeenIso: string;
	lastSeenIso: string;
};

export type GitHubIssueRecord = {
	number: number;
	state: "open" | "closed";
	body: string;
	htmlUrl?: string;
};

export type GitHubIssueClient = {
	findByFingerprint(fingerprint: string): Promise<GitHubIssueRecord | undefined>;
	getIssue(issueNumber: number): Promise<GitHubIssueRecord | undefined>;
	createIssue(params: { title: string; body: string; labels: readonly string[] }): Promise<GitHubIssueRecord>;
	updateIssue(issueNumber: number, params: { body: string; state?: "open" | "closed" }): Promise<GitHubIssueRecord>;
	commentOnIssue(issueNumber: number, body: string): Promise<void>;
	readonly rateLimitedUntilMs: number;
};

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_MAX_NEW_PER_HOUR = 20;
const DEFAULT_UPDATE_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_API_BASE_URL = "https://api.github.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** Read GitHub error-reporting configuration from env; returns undefined when unset or disabled. */
export function gitHubErrorReportingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GitHubErrorReportingConfig | undefined {
	if (env.GITHUB_ERROR_REPORTING_ENABLED === "false" || env.GITHUB_ERROR_REPORTING_ENABLED === "0") return undefined;
	if ((env.NODE_ENV === "test" || env.BUN_ENV === "test") && env.GITHUB_ERROR_REPORTING_ENABLED !== "true") return undefined;
	const token = env.GITHUB_ERROR_REPORTING_TOKEN?.trim();
	const repo = env.GITHUB_ERROR_REPORTING_REPO?.trim();
	if (!token || !repo || !REPO_PATTERN.test(repo)) return undefined;
	const rawLabels = env.GITHUB_ERROR_REPORTING_LABELS?.split(",").map((label) => label.trim()).filter(Boolean) ?? [];
	const labels = [...new Set(["prod-error", ...rawLabels])];
	const parsedCap = Number.parseInt(env.GITHUB_ERROR_REPORTING_MAX_NEW_PER_HOUR ?? "", 10);
	const parsedCooldown = Number.parseInt(env.GITHUB_ERROR_REPORTING_UPDATE_COOLDOWN_MS ?? "", 10);
	return {
		token,
		repo,
		labels,
		maxNewIssuesPerHour: Number.isSafeInteger(parsedCap) && parsedCap > 0 ? parsedCap : DEFAULT_MAX_NEW_PER_HOUR,
		updateCooldownMs: Number.isSafeInteger(parsedCooldown) && parsedCooldown >= 0 ? parsedCooldown : DEFAULT_UPDATE_COOLDOWN_MS,
		apiBaseUrl: (env.GITHUB_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL).replace(/\/$/, ""),
		requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
	};
}

export function fingerprintMarker(fingerprint: string): string {
	return `<!-- error-fingerprint:${fingerprint} -->`;
}

/** Parse embedded incident metadata from an existing GitHub issue body. */
export function parseIncidentMetadata(body: string): { fingerprint?: string; count: number; firstSeenIso?: string } {
	const fpMatch = body.match(/<!--\s*error-fingerprint:([a-f0-9]{8,64})\s*-->/i);
	const countMatch = body.match(/<!--\s*error-count:(\d+)\s*-->/i);
	const firstSeenMatch = body.match(/<!--\s*error-first-seen:([^\s>]+)\s*-->/i);
	const parsedCount = countMatch?.[1] ? Number.parseInt(countMatch[1], 10) : 1;
	return {
		...(fpMatch?.[1] ? { fingerprint: fpMatch[1].toLowerCase() } : {}),
		count: Number.isSafeInteger(parsedCount) && parsedCount > 0 ? parsedCount : 1,
		...(firstSeenMatch?.[1] ? { firstSeenIso: firstSeenMatch[1] } : {}),
	};
}

function escapeMarkdownCodeFence(text: string): string {
	return text.replace(/```/g, "``\u200b`");
}

export function renderIssueTitle(snapshot: IncidentSnapshot): string {
	const scope = snapshot.providerKey
		? `${snapshot.source}:${snapshot.providerKey}`
		: snapshot.jobType
			? `${snapshot.source}:${snapshot.jobType}`
			: snapshot.source;
	const summary = normalizeErrorText(snapshot.message) || snapshot.errorName;
	const raw = `[prod][${scope}] ${snapshot.category}: ${summary}`;
	return raw.length <= 140 ? raw : `${raw.slice(0, 137)}...`;
}

export function renderIssueLabels(baseLabels: readonly string[], snapshot: IncidentSnapshot): string[] {
	const labels = [...baseLabels, `source:${snapshot.source}`];
	if (snapshot.providerKey) labels.push(`provider:${snapshot.providerKey}`);
	return [...new Set(labels)];
}

export function renderIssueBody(snapshot: IncidentSnapshot): string {
	const rows: Array<[string, string]> = [
		["Source", `\`${snapshot.source}\``],
		["Category", `\`${snapshot.category}\``],
		...(snapshot.providerKey ? [["Provider", `\`${snapshot.providerKey}\``] as [string, string]] : []),
		...(snapshot.jobType ? [["Job type", `\`${snapshot.jobType}\``] as [string, string]] : []),
		...(snapshot.routePath ? [["Route", `\`${snapshot.routePath}\``] as [string, string]] : []),
		["Error", `\`${snapshot.errorName}\``],
		["Occurrences", `**${snapshot.totalCount}**`],
		["First seen", `\`${snapshot.firstSeenIso}\``],
		["Last seen", `\`${snapshot.lastSeenIso}\``],
		["Fingerprint", `\`${snapshot.fingerprint}\``],
		["Host", `\`${hostname()}\``],
	];

	const sections: string[] = [
		fingerprintMarker(snapshot.fingerprint),
		`<!-- error-count:${snapshot.totalCount} -->`,
		`<!-- error-first-seen:${snapshot.firstSeenIso} -->`,
		"",
		"| Field | Value |",
		"| --- | --- |",
		...rows.map(([k, v]) => `| ${k} | ${v} |`),
		"",
		"### Latest Error Message",
		"",
		"```text",
		escapeMarkdownCodeFence(snapshot.message),
		"```",
	];

	if (Object.keys(snapshot.context).length > 0) {
		sections.push(
			"",
			"### Latest Context",
			"",
			"```json",
			escapeMarkdownCodeFence(JSON.stringify(snapshot.context, null, 2)),
			"```",
		);
	}

	if (snapshot.stack) {
		sections.push(
			"",
			"<details>",
			"<summary>Stack trace</summary>",
			"",
			"```text",
			escapeMarkdownCodeFence(snapshot.stack),
			"```",
			"",
			"</details>",
		);
	}

	return sections.join("\n");
}

export function renderReopenComment(snapshot: IncidentSnapshot): string {
	const lines = [
		`Reopened automatically after recurring at \`${snapshot.lastSeenIso}\` (occurrence **#${snapshot.totalCount}**).`,
		"",
		"```text",
		escapeMarkdownCodeFence(snapshot.message),
		"```",
	];
	if (Object.keys(snapshot.context).length > 0) {
		lines.push(
			"",
			"```json",
			escapeMarkdownCodeFence(JSON.stringify(snapshot.context, null, 2)),
			"```",
		);
	}
	return lines.join("\n");
}

function asIssueRecord(raw: unknown): GitHubIssueRecord | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.number !== "number" || !Number.isSafeInteger(obj.number)) return undefined;
	const state = obj.state === "closed" ? "closed" : obj.state === "open" ? "open" : undefined;
	if (!state) return undefined;
	return {
		number: obj.number,
		state,
		body: typeof obj.body === "string" ? obj.body : "",
		...(typeof obj.html_url === "string" ? { htmlUrl: obj.html_url } : {}),
	};
}

function pickBestMatchingIssue(items: readonly unknown[], marker: string): GitHubIssueRecord | undefined {
	const matches = items
		.map(asIssueRecord)
		.filter((issue): issue is GitHubIssueRecord => Boolean(issue && issue.body.includes(marker)));
	return matches.find((issue) => issue.state === "open") ?? matches[0];
}

export function createGitHubIssueClient(
	config: GitHubErrorReportingConfig,
	deps: { fetch?: typeof fetch; now?: () => number } = {},
): GitHubIssueClient {
	const fetchImpl = deps.fetch ?? globalThis.fetch;
	const now = deps.now ?? Date.now;
	let rateLimitedUntilMs = 0;

	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${config.token}`,
		"x-github-api-version": "2022-11-28",
		"user-agent": "phishing-reporter-error-monitor",
		"content-type": "application/json",
	} as const;

	function recordRateLimit(response: Response): void {
		const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
		if (Number.isFinite(retryAfter) && retryAfter > 0) {
			rateLimitedUntilMs = Math.max(rateLimitedUntilMs, now() + retryAfter * 1_000);
			return;
		}
		if (response.headers.get("x-ratelimit-remaining") === "0") {
			const resetEpoch = Number.parseInt(response.headers.get("x-ratelimit-reset") ?? "", 10);
			if (Number.isFinite(resetEpoch) && resetEpoch > 0) {
				rateLimitedUntilMs = Math.max(rateLimitedUntilMs, resetEpoch * 1_000);
			}
		}
	}

	async function requestJson(method: "GET" | "POST" | "PATCH", pathname: string, body?: unknown): Promise<{ status: number; json: unknown; response: Response }> {
		const response = await fetchImpl(`${config.apiBaseUrl}${pathname}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(config.requestTimeoutMs),
		});
		recordRateLimit(response);
		const text = await response.text();
		let json: unknown;
		try {
			json = text ? JSON.parse(text) : undefined;
		} catch {
			json = undefined;
		}
		return { status: response.status, json, response };
	}

	return {
		get rateLimitedUntilMs() {
			return rateLimitedUntilMs;
		},

		async findByFingerprint(fingerprint: string): Promise<GitHubIssueRecord | undefined> {
			const marker = fingerprintMarker(fingerprint);
			const query = `repo:${config.repo} is:issue "error-fingerprint:${fingerprint}"`;
			const search = await requestJson("GET", `/search/issues?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=5`);
			if (search.status >= 200 && search.status < 300) {
				const items = Array.isArray((search.json as { items?: unknown } | undefined)?.items)
					? (search.json as { items: unknown[] }).items
					: [];
				return pickBestMatchingIssue(items, marker);
			}
			// Fall back to listing issues by label when GitHub's Search API rate-limits (30 req/min).
			if (search.status === 403 || search.status === 429) {
				const primaryLabel = config.labels[0] ?? "prod-error";
				const list = await requestJson(
					"GET",
					`/repos/${config.repo}/issues?labels=${encodeURIComponent(primaryLabel)}&state=all&sort=updated&direction=desc&per_page=100`,
				);
				if (list.status >= 200 && list.status < 300 && Array.isArray(list.json)) {
					return pickBestMatchingIssue(list.json, marker);
				}
			}
			throw new Error(`GitHub issue lookup failed with HTTP ${search.status}.`);
		},

		async getIssue(issueNumber: number): Promise<GitHubIssueRecord | undefined> {
			const result = await requestJson("GET", `/repos/${config.repo}/issues/${issueNumber}`);
			if (result.status === 404) return undefined;
			if (result.status < 200 || result.status >= 300) {
				throw new Error(`GitHub issue #${issueNumber} fetch failed with HTTP ${result.status}.`);
			}
			return asIssueRecord(result.json);
		},

		async createIssue(params: { title: string; body: string; labels: readonly string[] }): Promise<GitHubIssueRecord> {
			const result = await requestJson("POST", `/repos/${config.repo}/issues`, {
				title: params.title,
				body: params.body,
				labels: [...params.labels],
			});
			const record = result.status >= 200 && result.status < 300 ? asIssueRecord(result.json) : undefined;
			if (!record) throw new Error(`GitHub issue creation failed with HTTP ${result.status}.`);
			return record;
		},

		async updateIssue(issueNumber: number, params: { body: string; state?: "open" | "closed" }): Promise<GitHubIssueRecord> {
			const result = await requestJson("PATCH", `/repos/${config.repo}/issues/${issueNumber}`, {
				body: params.body,
				...(params.state ? { state: params.state } : {}),
			});
			const record = result.status >= 200 && result.status < 300 ? asIssueRecord(result.json) : undefined;
			if (!record) throw new Error(`GitHub issue #${issueNumber} update failed with HTTP ${result.status}.`);
			return record;
		},

		async commentOnIssue(issueNumber: number, body: string): Promise<void> {
			const result = await requestJson("POST", `/repos/${config.repo}/issues/${issueNumber}/comments`, { body });
			if (result.status < 200 || result.status >= 300) {
				throw new Error(`GitHub issue #${issueNumber} comment failed with HTTP ${result.status}.`);
			}
		},
	};
}
