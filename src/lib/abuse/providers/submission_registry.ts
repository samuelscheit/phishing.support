import { abuseTargetTypes, type AbuseTargetType } from "../schema";
import { isOnionHost, isOnionUrl } from "../security/security";
import type { ProviderSubmissionProvider } from "./submission_contracts";
import { providerDefinitionHasValidHash } from "./kit/pin";

export type ProviderSubmissionRegistry = {
	list(): readonly ProviderSubmissionProvider[];
	get(key: string): ProviderSubmissionProvider | undefined;
	getForMailbox(mailbox: string | undefined, allegationCategory?: string): ProviderSubmissionProvider | undefined;
	getForRegistrarId(registrarId: number | undefined, allegationCategory?: string): ProviderSubmissionProvider | undefined;
	listSupplemental(): readonly ProviderSubmissionProvider[];
	listSupplementalForTarget(target: { targetType: AbuseTargetType; normalizedTarget?: string; observedUrls: readonly string[]; allegationCategory?: string }): readonly ProviderSubmissionProvider[];
};

/**
 * Canonicalize a provider-declared mailbox for exact matching. Definitions are
 * code-owned, so this deliberately accepts only a plain mailbox rather than
 * display-name or header syntax.
 */
function normalizeExactMailbox(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const mailbox = value.trim().toLowerCase();
	if (mailbox.length > 320 || /[\r\n\0]/.test(mailbox)) return undefined;
	return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(mailbox)
		? mailbox
		: undefined;
}

/**
 * Compose direct-submission providers without coupling generic routing to any
 * concrete implementation. Duplicate mailbox ownership is rejected before an
 * irreversible request can be routed ambiguously.
 */
export function createProviderSubmissionRegistry(providers: readonly ProviderSubmissionProvider[]): ProviderSubmissionRegistry {
	const registeredProviders = [...providers] as readonly ProviderSubmissionProvider[];
	const byKey = new Map<string, ProviderSubmissionProvider>();
	const byMailbox = new Map<string, ProviderSubmissionProvider>();
	const byRegistrarId = new Map<number, ProviderSubmissionProvider>();

	for (const provider of registeredProviders) {
		const { definition } = provider;
		if (byKey.has(definition.key)) throw new Error(`Duplicate provider submission key ${definition.key}.`);
		if (!providerDefinitionHasValidHash(definition)) throw new Error(`Provider submission ${definition.key} has an invalid content hash.`);
		if (!Array.isArray(definition.exactMailboxes)) throw new Error(`Provider submission ${definition.key} must declare exact mailboxes as an array.`);
		if (!definition.supplemental && definition.exactMailboxes.length === 0 && !definition.registrarIds?.length) {
			throw new Error(`Provider submission ${definition.key} must declare an exact mailbox, a registrar ID, or be supplemental.`);
		}
		for (const registrarId of definition.registrarIds ?? []) {
			if (!Number.isSafeInteger(registrarId) || registrarId <= 0) throw new Error(`Invalid registrar ID for provider submission ${definition.key}.`);
			const existing = byRegistrarId.get(registrarId);
			if (existing) throw new Error(`Registrar ID ${registrarId} is registered by both ${existing.definition.key} and ${definition.key}.`);
			byRegistrarId.set(registrarId, provider);
		}
		if (definition.supplemental && (!Array.isArray(definition.supplementalTargets) || definition.supplementalTargets.length === 0)) {
			throw new Error(`Supplemental provider submission ${definition.key} must declare at least one target rule.`);
		}
		for (const rule of definition.supplementalTargets ?? []) {
			if (!abuseTargetTypes.includes(rule.targetType)) {
				throw new Error(`Supplemental provider submission ${definition.key} has an invalid target type.`);
			}
			if (rule.observedUrlPattern !== undefined) new RegExp(rule.observedUrlPattern);
			if (rule.normalizedTargetPattern !== undefined) new RegExp(rule.normalizedTargetPattern);
		}

		byKey.set(definition.key, provider);
		for (const declaredMailbox of definition.exactMailboxes) {
			const mailbox = normalizeExactMailbox(declaredMailbox);
			if (!mailbox) throw new Error(`Invalid exact mailbox for provider submission ${definition.key}.`);
			const existing = byMailbox.get(mailbox);
			if (existing) {
				throw new Error(`Exact mailbox ${mailbox} is registered by both ${existing.definition.key} and ${definition.key}.`);
			}
			byMailbox.set(mailbox, provider);
		}
	}

	const supplementalProviders = registeredProviders.filter((provider) => provider.definition.supplemental);
	// Resolution picks only a provider that can file now; `get` still finds every one, for routes already pinned to it.
	const acceptsCategory = (provider: ProviderSubmissionProvider, allegationCategory?: string) =>
		provider.allegationCategories === undefined || allegationCategory === undefined || provider.allegationCategories.includes(allegationCategory);
	const ifAvailable = (provider: ProviderSubmissionProvider | undefined, allegationCategory?: string) =>
		provider && (provider.available?.() ?? true) && acceptsCategory(provider, allegationCategory) ? provider : undefined;
	return {
		list: () => registeredProviders,
		get: (key) => byKey.get(key),
		getForMailbox: (mailbox, allegationCategory) => {
			const normalized = normalizeExactMailbox(mailbox);
			return normalized ? ifAvailable(byMailbox.get(normalized), allegationCategory) : undefined;
		},
		getForRegistrarId: (registrarId, allegationCategory) =>
			registrarId !== undefined && Number.isSafeInteger(registrarId) ? ifAvailable(byRegistrarId.get(registrarId), allegationCategory) : undefined,
		listSupplemental: () => supplementalProviders,
		listSupplementalForTarget: (target) => {
			// Tor `.onion` hidden services cannot be scanned or listed by clearnet blocklists;
			// skip supplemental routes so the site still flows into campaign detection without noise.
			if (target.targetType === "domain" && target.normalizedTarget !== undefined && isOnionHost(target.normalizedTarget)) {
				return [];
			}
			return supplementalProviders.filter((provider) =>
				ifAvailable(provider) && provider.definition.supplementalTargets!.some((rule) =>
					rule.targetType === target.targetType
					&& (!rule.requiresObservedUrl || target.observedUrls.some((url) => !isOnionUrl(url)))
					&& (rule.observedUrlPattern === undefined || target.observedUrls.some((url) => !isOnionUrl(url) && new RegExp(rule.observedUrlPattern!).test(url)))
					&& (rule.normalizedTargetPattern === undefined || (target.normalizedTarget !== undefined && new RegExp(rule.normalizedTargetPattern).test(target.normalizedTarget)))
					&& (rule.allegationCategories === undefined || target.allegationCategory === undefined || rule.allegationCategories.includes(target.allegationCategory)),
				),
			);
		},
	};
}
