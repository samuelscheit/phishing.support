import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { RegistryCache, RegistryCacheEntry } from "./types";

export const DEFAULT_REGISTRY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function defaultRegistryCacheDir(): string {
	return path.join(process.cwd(), "data", "license_verification_cache");
}

function cacheFileBase(cacheDir: string, key: string): string {
	const safePrefix = key.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 48);
	const digest = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
	return path.join(cacheDir, `${safePrefix}-${digest}`);
}

/** Disk-backed registry cache storing raw payloads alongside a JSON metadata sidecar. */
export function createDiskRegistryCache(cacheDir: string = defaultRegistryCacheDir()): RegistryCache {
	return {
		async get(key: string, maxAgeMs: number, nowMs: number): Promise<RegistryCacheEntry | undefined> {
			const base = cacheFileBase(cacheDir, key);
			try {
				const [metaRaw, data] = await Promise.all([
					fs.readFile(`${base}.meta.json`, "utf8"),
					fs.readFile(`${base}.bin`),
				]);
				const meta = JSON.parse(metaRaw) as { fetchedAt?: unknown };
				if (typeof meta.fetchedAt !== "number" || !Number.isFinite(meta.fetchedAt)) return undefined;
				if (nowMs - meta.fetchedAt > maxAgeMs) return undefined;
				return { fetchedAt: meta.fetchedAt, data: new Uint8Array(data) };
			} catch {
				return undefined;
			}
		},

		async set(key: string, data: Uint8Array, nowMs: number): Promise<void> {
			await fs.mkdir(cacheDir, { recursive: true });
			const base = cacheFileBase(cacheDir, key);
			const suffix = crypto.randomBytes(6).toString("hex");
			const tmpBin = `${base}.${suffix}.bin.tmp`;
			const tmpMeta = `${base}.${suffix}.meta.tmp`;
			await Promise.all([
				fs.writeFile(tmpBin, data),
				fs.writeFile(tmpMeta, JSON.stringify({ key, fetchedAt: nowMs }), "utf8"),
			]);
			await Promise.all([
				fs.rename(tmpBin, `${base}.bin`),
				fs.rename(tmpMeta, `${base}.meta.json`),
			]);
		},
	};
}

/** In-memory registry cache for tests and ephemeral runs. */
export function createMemoryRegistryCache(): RegistryCache {
	const entries = new Map<string, RegistryCacheEntry>();
	return {
		async get(key: string, maxAgeMs: number, nowMs: number): Promise<RegistryCacheEntry | undefined> {
			const entry = entries.get(key);
			if (!entry) return undefined;
			if (nowMs - entry.fetchedAt > maxAgeMs) return undefined;
			return entry;
		},

		async set(key: string, data: Uint8Array, nowMs: number): Promise<void> {
			entries.set(key, { fetchedAt: nowMs, data: new Uint8Array(data) });
		},
	};
}
