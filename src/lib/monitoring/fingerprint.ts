import { sha256Hex } from "../util/hash";
import { squash } from "../util/text";

export type ProductionErrorSource = "server" | "worker" | "provider" | "imap";

export type FingerprintInput = {
	source: ProductionErrorSource;
	category: string;
	/** Optional explicit stable key (e.g. provider + status + normalized reason). */
	fingerprintKey?: string;
	providerKey?: string;
	routePath?: string;
	jobType?: string;
	errorName?: string;
	message: string;
	stack?: string;
};

const SENSITIVE_KEY_PATTERN = /(?:pass(?:word)?|secret|token|cookie|authorization|api[-_]?key|credential|session|auth)/i;

/**
 * Replace high-cardinality tokens (IDs, URLs, domains, timestamps, IPs, hex)
 * so repeated occurrences of the same bug hash to one fingerprint.
 */
export function normalizeErrorText(text: string): string {
	return squash(
		text
			.replace(/\bPS-[0-9a-f]{12}(?:-R\d{1,20})?\b/gi, "<ref>")
			.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
			.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<timestamp>")
			.replace(/https?:\/\/[^\s"'<>)\]]+/gi, "<url>")
			.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>")
			.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>")
			.replace(/\b(?:0x)?[0-9a-f]{8,}\b/gi, "<hex>")
			.replace(/\b(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+\b/gi, "<duration>")
			.replace(/\b\d+\b/g, "<n>"),
	).slice(0, 300);
}

/**
 * Extract the top application stack frames (relative path + function + line)
 * while stripping absolute checkout/container prefixes, runtime internals, and
 * Bun/JSC JIT `(unknown)` / native frames.
 */
export function extractAppStackFrames(stack: string | undefined, maxFrames = 3): string[] {
	if (!stack) return [];
	const frames: string[] = [];
	for (const rawLine of stack.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("at ")) continue;
		if (
			line.includes("node_modules")
			|| line.includes("node:")
			|| line.includes("bun:")
			|| line.includes("<anonymous>")
			|| line.includes("(unknown)")
			|| line.includes("[native code]")
		) continue;
		const srcMatch = line.match(/(?:^at\s+(?:async\s+)?([^\s(]+)\s+\()?.*?(src\/[^\s):]+:\d+)/);
		if (!srcMatch?.[2]) continue;
		const fn = srcMatch[1] && !srcMatch[1].includes("/") ? `${srcMatch[1]}@` : "";
		frames.push(`${fn}${srcMatch[2]}`);
		if (frames.length >= maxFrames) break;
	}
	return frames;
}

/** Compute a 16-hex-char deterministic fingerprint for one production error class. */
export function computeErrorFingerprint(input: FingerprintInput): string {
	const explicitKey = input.fingerprintKey?.trim();
	if (explicitKey) {
		const parts = [
			`source=${input.source}`,
			`category=${input.category}`,
			`key=${explicitKey}`,
			...(input.providerKey ? [`provider=${input.providerKey}`] : []),
			...(input.routePath ? [`route=${input.routePath}`] : []),
			...(input.jobType ? [`job=${input.jobType}`] : []),
		];
		return sha256Hex(parts.join("\n")).slice(0, 16);
	}
	const parts = [
		`source=${input.source}`,
		`category=${input.category}`,
		...(input.providerKey ? [`provider=${input.providerKey}`] : []),
		...(input.routePath ? [`route=${input.routePath}`] : []),
		...(input.jobType ? [`job=${input.jobType}`] : []),
		...(input.errorName ? [`name=${input.errorName}`] : []),
		`msg=${normalizeErrorText(input.message)}`,
	];
	// Hash only the top application frame (throwing origin) so Bun/JSC JIT
	// turning deeper async caller frames into `(unknown)` cannot shift a
	// multi-frame window and split identical errors into separate issues.
	const [topFrame] = extractAppStackFrames(input.stack, 1);
	if (topFrame) parts.push(`frame=${topFrame}`);
	return sha256Hex(parts.join("\n")).slice(0, 16);
}

/** Extract name, message, and stack safely from any thrown value. */
export function describeUnknownError(error: unknown): { name: string; message: string; stack?: string } {
	if (error instanceof Error) {
		const message = error.message.trim() || error.name || "Error";
		return {
			name: error.name || "Error",
			message: message.slice(0, 2_000),
			...(error.stack ? { stack: error.stack.slice(0, 8_000) } : {}),
		};
	}
	if (typeof error === "string") {
		return { name: "Error", message: (error.trim() || "Unknown error").slice(0, 2_000) };
	}
	try {
		return { name: "Error", message: JSON.stringify(error).slice(0, 2_000) };
	} catch {
		return { name: "Error", message: String(error).slice(0, 2_000) };
	}
}

/** Deep-sanitize structured context values before publishing them to a GitHub issue. */
export function sanitizeContext(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 497)}...` : value;
	if (depth >= 4) return "[truncated]";
	if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeContext(item, depth + 1));
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
			if (entry === undefined) continue;
			out[key] = SENSITIVE_KEY_PATTERN.test(key) ? "[redacted]" : sanitizeContext(entry, depth + 1);
		}
		return out;
	}
	return String(value);
}
