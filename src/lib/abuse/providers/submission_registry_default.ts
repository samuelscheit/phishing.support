import type { AbuseTargetType } from "../schema";
import { alibabaCloudProvider } from "./alibaba_cloud";
import { apwgReportMailProvider } from "./apwg_report_mail";
import { awsProvider } from "./aws";
import { banxaProvider } from "./banxa";
import { cloudflareProvider } from "./cloudflare";
import { digitalOceanProvider } from "./digitalocean";
import { discordDsaProvider } from "./discord_dsa";
import { discordWebhookProvider } from "./discord_webhook";
import { dynadotProvider } from "./dynadot";
import { eranetProvider } from "./eranet";
import { globalDomainGroupProvider } from "./globaldomaingroup";
import { gnameProvider } from "./gname";
import { goDaddyProvider } from "./godaddy";
import { inwxProvider } from "./inwx";
import { jumingProvider } from "./juming";
import { googleCloudProvider } from "./google_cloud";
import { nameSiloProvider } from "./namesilo";
import { microsoftProvider } from "./microsoft";
import { nameCom } from "./name_com";
import { netcraftProvider } from "./netcraft";
import { netcraftMailProvider } from "./netcraft_mail";
import { createProviderSubmissionRegistry } from "./submission_registry";
import type { ProviderSubmissionProvider } from "./submission_contracts";
import { tencentProvider } from "./tencent";
import { newfoldProvider } from "./newfold";
import { porkbun } from "./porkbun";
import { publicDomainRegistryProvider } from "./publicdomainregistry";
import { spamhausProvider } from "./spamhaus";
import { squarespaceProvider } from "./squarespace";
import { tonic } from "./tonic";
import { tucowsProvider } from "./tucows";
import { xDsaProvider } from "./x_dsa";

/**
 * The one composition root for code-owned direct-submission providers. Generic
 * resolver and worker code dispatch only through the functions below; they do
 * not import or branch on a concrete provider.
 */
const registry = createProviderSubmissionRegistry([
	cloudflareProvider,
	tencentProvider,
	alibabaCloudProvider,
	awsProvider,
	microsoftProvider,
	nameSiloProvider,
	eranetProvider,
	gnameProvider,
	inwxProvider,
	jumingProvider,
	googleCloudProvider,
	netcraftProvider,
	netcraftMailProvider,
	apwgReportMailProvider,
	spamhausProvider,
	discordWebhookProvider,
	discordDsaProvider,
	xDsaProvider,
	tucowsProvider,
	publicDomainRegistryProvider,
	newfoldProvider,
	goDaddyProvider,
	nameCom.provider,
	tonic.provider,
	porkbun.provider,
	dynadotProvider,
	globalDomainGroupProvider,
	digitalOceanProvider,
	squarespaceProvider,
	banxaProvider,
]);

export function listProviderSubmissionProviders(): readonly ProviderSubmissionProvider[] {
	return registry.list();
}

export function getProviderSubmissionProvider(key: string): ProviderSubmissionProvider | undefined {
	return registry.get(key);
}

export function getProviderSubmissionProviderForMailbox(mailbox: string | undefined, allegationCategory?: string): ProviderSubmissionProvider | undefined {
	return registry.getForMailbox(mailbox, allegationCategory);
}

export function getProviderSubmissionProviderForRegistrarId(registrarId: number | undefined, allegationCategory?: string): ProviderSubmissionProvider | undefined {
	return registry.getForRegistrarId(registrarId, allegationCategory);
}

/** The deployment's own mailboxes, other than the service's, that providers mail (`reporterMailbox`). */
export function providerReporterMailboxes(): string[] {
	return [...new Set(registry.list().flatMap((provider) => provider.reporterMailbox?.() ?? []))];
}

export function listSupplementalProviderSubmissionProvidersForTarget(target: {
	targetType: AbuseTargetType;
	normalizedTarget?: string;
	observedUrls: readonly string[];
	allegationCategory?: string;
}): readonly ProviderSubmissionProvider[] {
	return registry.listSupplementalForTarget(target);
}
