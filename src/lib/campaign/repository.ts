import type { CapturePage } from "../website/visit/capture_files";
import type { WebsiteRoute } from "../website/types";
import { and, asc, desc, eq, gt, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";

import { getDb, type DbExecutor, type Transaction } from "../db";
import { DAY_MS } from "../util/date_time";
import { generateId } from "../db/ids";
import { abuseProviderRoutes, abuseReportCases, abuseReports, abuseTargets, submissions, type Submission } from "../db/schema";
import { mjpSubmissions } from "../referral/mjp/schema";
import { routeInfrastructure } from "../referral/infrastructure";
import { providerLead } from "../referral/provider_leads";
import { assignCampaigns } from "./cluster";
import { publicWithdrawal } from "./withdrawals";
import type { VisitorGuidance } from "./guidance";
import type { ExtractedIndicator } from "./indicators";
import { campaignSiteKey, groupMembersBySite, judgedSitePage, memberKey, reportSite, type CampaignMember, type CampaignSite } from "./members";
import { campaignIndicators, campaignMembers, campaigns, campaignSiteFacts, kitHashChecks, kitHostChecks, kitSiblingFinds, type Campaign, type CampaignIndicator } from "./schema";

export type CampaignMemberView = CampaignSite & {
	joinedAt: Date;
	/** The case's judged page of the site, else the site's first reported URL. */
	url: string;
	/** The captured judged page (route and step), when the case captured one of the site. */
	page?: CapturePage;
	status: Submission["status"];
	/** When the case was opened: when the site was first seen by it. */
	createdAt: Date;
	indicators: CampaignIndicator[];
};

export type CampaignSummary = {
	campaign: Campaign;
	memberCount: number;
	firstSeenAt: Date;
	lastSeenAt: Date;
	/** Linking indicators by kind, counted once per distinct value. */
	linkingIndicators: Record<string, number>;
	sampleUrls: string[];
	/** True when any site server, origin IP, hoster, or IBAN of the campaign sits in Germany (DE). */
	hasGermanServer: boolean;
	/** Short labels for German hosters/IPs detected in stored records. */
	germanHosts: string[];
	/** Latest MJP filing summary for this campaign, when one exists. */
	mjpSummary?: {
		count: number;
		latestStatus: string;
		remoteStatus?: string;
		caseReference?: string;
		authorityName: string;
	};
};

const isMember = (member: CampaignMember) => and(eq(campaignMembers.submissionId, member.submissionId), eq(campaignMembers.reportId, member.reportId));

/**
 * The site reports of website cases, by case age, then report: each primary
 * report (no idempotency key) a case filed itself, and each it joined
 * because another case reported the site first. Derived reports (a data
 * drop, a payload host) and a funnel's keyed reports are no site of the case.
 */
function siteReports(executor: DbExecutor, filter: { submissionId?: bigint; reportedOnly?: boolean }): CampaignMember[] {
	const caseFilter = and(
		eq(submissions.kind, "website"),
		// A collected host stands in its site group's report like a case that joined it.
		filter.reportedOnly ? inArray(submissions.status, ["reported", "collected"]) : undefined,
		// A retracted (or dismissed) report confirms no site, whatever its case's status.
		filter.reportedOnly ? ne(abuseReports.status, "canceled") : undefined,
		filter.submissionId === undefined ? undefined : eq(submissions.id, filter.submissionId),
	);
	const owned = executor
		.select({ submissionId: submissions.id, reportId: abuseReports.id, openedAt: submissions.createdAt })
		.from(abuseReports)
		.innerJoin(submissions, eq(submissions.id, abuseReports.submissionId))
		.where(and(isNull(abuseReports.idempotencyKey), caseFilter))
		.all();
	const joined = executor
		.select({ submissionId: submissions.id, reportId: abuseReports.id, openedAt: submissions.createdAt })
		.from(abuseReportCases)
		.innerJoin(abuseReports, eq(abuseReports.id, abuseReportCases.reportId))
		.innerJoin(submissions, eq(submissions.id, abuseReportCases.submissionId))
		.where(and(eq(abuseReportCases.role, "primary"), caseFilter))
		.all();
	return [...owned, ...joined]
		.sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime() || Number(a.submissionId - b.submissionId) || Number(a.reportId - b.reportId))
		.map(({ submissionId, reportId }) => ({ submissionId, reportId }));
}

/** The site each report is about, with the first URL it reported. */
function reportSites(executor: DbExecutor, reportIds: readonly bigint[]): Map<bigint, { site: string; url: string }> {
	const sites = new Map<bigint, { site: string; url: string }>();
	if (!reportIds.length) return sites;
	const targets = executor
		.select({ reportId: abuseTargets.reportId, normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls })
		.from(abuseTargets)
		.where(inArray(abuseTargets.reportId, [...new Set(reportIds)]))
		.orderBy(asc(abuseTargets.ordinal))
		.all();
	for (const target of targets) {
		const fallbackHost = target.normalizedTarget.includes(":") && !target.normalizedTarget.startsWith("[") ? `[${target.normalizedTarget}]` : target.normalizedTarget;
		if (!sites.has(target.reportId)) sites.set(target.reportId, { site: reportSite(target), url: target.observedUrls[0] ?? `https://${fallbackHost}/` });
	}
	return sites;
}

/**
 * Recompute every campaign from the linking indicators on record. Members
 * keep the oldest campaign id of their group; merged and emptied campaigns
 * are marked, never deleted, because referrals were filed under them. A
 * retracted case is no member, and its indicators link nothing: a member it
 * held is dropped, and sites joined only through it part.
 */
function recluster(tx: Transaction): void {
	const standing = and(eq(submissions.id, campaignIndicators.submissionId), ne(submissions.status, "retracted"));
	const reportStanding = and(eq(abuseReports.id, campaignIndicators.reportId), ne(abuseReports.status, "canceled"));
	const links = tx
		.select({ submissionId: campaignIndicators.submissionId, reportId: campaignIndicators.reportId, kind: campaignIndicators.kind, value: campaignIndicators.value })
		.from(campaignIndicators)
		.innerJoin(submissions, standing)
		.innerJoin(abuseReports, reportStanding)
		.where(eq(campaignIndicators.links, true))
		.all();
	const existingRows = tx.select().from(campaignMembers).all();
	const existing = new Map(existingRows.map((row) => [memberKey(row), row.campaignId]));
	// Every site a reported website case confirmed is a member, and every member with indicators on record was one.
	const sites = [
		...siteReports(tx, { reportedOnly: true }),
		...tx.selectDistinct({ submissionId: campaignIndicators.submissionId, reportId: campaignIndicators.reportId }).from(campaignIndicators).innerJoin(submissions, standing).innerJoin(abuseReports, reportStanding).all(),
	];
	const members = new Map<string, CampaignMember>();
	for (const member of [...existingRows, ...sites]) members.set(memberKey(member), { submissionId: member.submissionId, reportId: member.reportId });
	const assignment = assignCampaigns({
		links: links.map((link) => ({ member: memberKey(link), key: `${link.kind}:${link.value}` })),
		sites: [...new Set(sites.map(memberKey))],
		existing,
		newId: generateId,
	});
	const timestamp = new Date();
	for (const campaignId of assignment.created) {
		tx.insert(campaigns).values({ id: campaignId, createdAt: timestamp, updatedAt: timestamp }).run();
	}
	const touched = new Set<bigint>();
	for (const [key, campaignId] of assignment.membership) {
		const previous = existing.get(key);
		if (previous === campaignId) continue;
		const member = members.get(key)!;
		touched.add(campaignId);
		if (previous !== undefined) touched.add(previous);
		if (previous === undefined) {
			tx.insert(campaignMembers).values({ ...member, campaignId, joinedAt: timestamp }).run();
		} else {
			tx.update(campaignMembers).set({ campaignId, joinedAt: timestamp }).where(isMember(member)).run();
		}
	}
	for (const [key, previous] of existing) {
		if (assignment.membership.has(key)) continue;
		tx.delete(campaignMembers).where(isMember(members.get(key)!)).run();
		touched.add(previous);
	}
	for (const [absorbed, into] of assignment.merged) {
		tx.update(campaigns).set({ mergedInto: into, updatedAt: timestamp }).where(eq(campaigns.id, absorbed)).run();
	}
	for (const campaignId of touched) {
		tx.update(campaigns).set({ updatedAt: timestamp }).where(eq(campaigns.id, campaignId)).run();
	}
}

/** Sites outside a report's own campaign that may share a kit file before it counts as everyone's, not the kit's. */
const MAX_UNRELATED_KIT_FILE_SITES = 2;

/** How long a campaign stays active after a confirmed member joins. */
export const CAMPAIGN_ACTIVE_FOR_MS = 14 * DAY_MS;

export const CampaignRepository = {
	/**
	 * Whether a file of a reported site is one many sites serve, so serving
	 * it proves nothing about which site it is: a published library file
	 * (jsDelivr), a file the campaign indicators already set aside as a
	 * library or platform file, or one recorded for sites on more registrable
	 * domains outside the report's campaign than one operator's kit reaches.
	 */
	async isSharedKitFile(sha256: string, reportId: bigint): Promise<boolean> {
		const db = await getDb();
		if (db.select().from(kitHashChecks).where(eq(kitHashChecks.sha256, sha256)).get()?.library) return true;
		const recorded = db.select({ reportId: campaignIndicators.reportId, links: campaignIndicators.links })
			.from(campaignIndicators)
			.where(and(eq(campaignIndicators.kind, "kit_fingerprint"), eq(campaignIndicators.value, sha256)))
			.all();
		if (recorded.some(({ links }) => !links)) return true;
		const own = new Set(db.select({ campaignId: campaignMembers.campaignId }).from(campaignMembers).where(eq(campaignMembers.reportId, reportId)).all().map(({ campaignId }) => campaignId));
		const others = [...new Set(recorded.map((entry) => entry.reportId))].filter((other) => other !== reportId);
		if (!others.length) return false;
		const related = new Set(own.size
			? db.select({ reportId: campaignMembers.reportId }).from(campaignMembers)
				.where(and(inArray(campaignMembers.reportId, others), inArray(campaignMembers.campaignId, [...own])))
				.all().map((entry) => entry.reportId)
			: []);
		const unrelated = others.filter((other) => !related.has(other));
		if (!unrelated.length) return false;
		const sites = new Set(db.select({ normalizedTarget: abuseTargets.normalizedTarget, observedUrls: abuseTargets.observedUrls }).from(abuseTargets)
			.where(and(inArray(abuseTargets.reportId, unrelated), eq(abuseTargets.ordinal, 0)))
			.all().map(reportSite));
		return sites.size > MAX_UNRELATED_KIT_FILE_SITES;
	},

	async getKitHashCheck(sha256: string) {
		const db = await getDb();
		return db.select().from(kitHashChecks).where(eq(kitHashChecks.sha256, sha256)).get();
	},

	async saveKitHashCheck(sha256: string, library: string | undefined) {
		const db = await getDb();
		await db.insert(kitHashChecks)
			.values({ sha256, library: library ?? null, checkedAt: new Date() })
			.onConflictDoUpdate({ target: kitHashChecks.sha256, set: { library: library ?? null, checkedAt: new Date() } });
	},

	/** Record that a search under the seed's `reportId` found each site (its website dedupe key) through these kit files; a find already on record stays as first found. */
	async recordKitSiblingFinds(reportId: bigint, finds: ReadonlyArray<{ site: string; hashes: readonly string[] }>, at = new Date()) {
		const rows = finds.flatMap(({ site, hashes }) => [...new Set(hashes)].map((sha256) => ({ sha256, site, reportId, foundAt: at })));
		if (!rows.length) return;
		const db = await getDb();
		await db.insert(kitSiblingFinds).values(rows).onConflictDoNothing();
	},

	/** Every site a kit file's searches found, once per seed report whose search found it. */
	async listKitSiblingFinds(sha256: string): Promise<Array<{ site: string; reportId: bigint }>> {
		const db = await getDb();
		return db.select({ site: kitSiblingFinds.site, reportId: kitSiblingFinds.reportId }).from(kitSiblingFinds).where(eq(kitSiblingFinds.sha256, sha256)).orderBy(asc(kitSiblingFinds.foundAt), asc(kitSiblingFinds.site), asc(kitSiblingFinds.reportId)).all();
	},

	async getKitHostCheck(host: string) {
		const db = await getDb();
		return db.select().from(kitHostChecks).where(eq(kitHostChecks.host, host)).get();
	},

	async saveKitHostCheck(host: string, platform: boolean) {
		const db = await getDb();
		await db.insert(kitHostChecks)
			.values({ host, platform, checkedAt: new Date() })
			.onConflictDoUpdate({ target: kitHostChecks.host, set: { platform, checkedAt: new Date() } });
	},

	/**
	 * Replace what is on record for one member with what it shows now and
	 * regroup campaigns in the same transaction, so a reader never sees the
	 * new indicators under the old grouping. Returns the member's campaign.
	 */
	async recordIndicators(member: CampaignMember, indicators: readonly ExtractedIndicator[]): Promise<bigint | undefined> {
		const db = await getDb();
		return db.transaction((tx) => {
			tx.delete(campaignIndicators).where(and(eq(campaignIndicators.submissionId, member.submissionId), eq(campaignIndicators.reportId, member.reportId))).run();
			const timestamp = new Date();
			for (const indicator of indicators) {
				tx.insert(campaignIndicators).values({ id: generateId(), submissionId: member.submissionId, reportId: member.reportId, ...indicator, createdAt: timestamp }).run();
			}
			recluster(tx);
			return tx.select().from(campaignMembers).where(isMember(member)).get()?.campaignId;
		}, { behavior: "immediate" });
	},

	/** The sites a website case confirmed, as members: one per site report it filed or joined. */
	async listCaseSites(submissionId: bigint): Promise<CampaignMember[]> {
		return siteReports(await getDb(), { submissionId });
	},

	/** Every site every reported website case confirmed, oldest case first, for a sweep over every member. */
	async listConfirmedSites(): Promise<CampaignMember[]> {
		return siteReports(await getDb(), { reportedOnly: true });
	},

	/** The site a member is about; undefined when its report is no site report of its case (a data drop's, a funnel's). */
	async siteOf(member: CampaignMember): Promise<string | undefined> {
		const db = await getDb();
		if (!siteReports(db, { submissionId: member.submissionId }).some((site) => site.reportId === member.reportId)) return undefined;
		return reportSites(db, [member.reportId]).get(member.reportId)?.site;
	},

	/** Every campaign ever made, merged ones included, oldest first. */
	async listAllCampaigns(): Promise<Campaign[]> {
		const db = await getDb();
		return db.select().from(campaigns).orderBy(asc(campaigns.id)).all();
	},

	async getCampaign(campaignId: bigint): Promise<Campaign | undefined> {
		const db = await getDb();
		return db.select().from(campaigns).where(eq(campaigns.id, campaignId)).get();
	},

	/** The campaign a merged one now lives in, following every merge. */
	async currentCampaignId(campaignId: bigint): Promise<bigint | undefined> {
		let current = await this.getCampaign(campaignId);
		for (let hops = 0; current?.mergedInto && hops < 100; hops += 1) current = await this.getCampaign(current.mergedInto);
		return current?.id;
	},

	/**
	 * A member's campaign and the kit files its campaign's search may look up
	 * for it (linking ones, and a platform's scoped to the site's domain): what
	 * a new search depends on.
	 */
	async searchState(member: CampaignMember): Promise<string> {
		const db = await getDb();
		const campaignId = db.select().from(campaignMembers).where(isMember(member)).get()?.campaignId;
		const files = db.select({ value: campaignIndicators.value, links: campaignIndicators.links, evidence: campaignIndicators.evidence }).from(campaignIndicators)
			.where(and(eq(campaignIndicators.submissionId, member.submissionId), eq(campaignIndicators.reportId, member.reportId), eq(campaignIndicators.kind, "kit_fingerprint")))
			.all()
			.filter((file) => file.links || file.evidence.scope)
			.map((file) => file.value)
			.sort();
		return `${campaignId?.toString() ?? "none"}:${files.join(",")}`;
	},

	async campaignForMember(member: CampaignMember): Promise<bigint | undefined> {
		const db = await getDb();
		return db.select().from(campaignMembers).where(isMember(member)).get()?.campaignId;
	},

	/** The campaign of each site a case is a member for, its oldest report first; one campaign can appear twice. */
	async listCaseMemberships(submissionId: bigint): Promise<Array<CampaignMember & { campaignId: bigint }>> {
		const db = await getDb();
		return db
			.select({ submissionId: campaignMembers.submissionId, reportId: campaignMembers.reportId, campaignId: campaignMembers.campaignId })
			.from(campaignMembers)
			.where(eq(campaignMembers.submissionId, submissionId))
			.orderBy(asc(campaignMembers.reportId))
			.all();
	},

	/** Every member of a campaign with what it showed, oldest case first. */
	/**
	 * The current campaigns X advertises: those with a site that loads an X
	 * Ads pixel (`x-pixel:`) or that an X account advertised (`ad_account`).
	 */
	async listXCampaignIds(): Promise<bigint[]> {
		const db = await getDb();
		const ids = db.selectDistinct({ campaignId: campaignMembers.campaignId })
			.from(campaignIndicators)
			.innerJoin(campaignMembers, and(eq(campaignMembers.submissionId, campaignIndicators.submissionId), eq(campaignMembers.reportId, campaignIndicators.reportId)))
			.where(or(and(eq(campaignIndicators.kind, "ad_pixel"), sql`${campaignIndicators.value} like 'x-pixel:%'`), eq(campaignIndicators.kind, "ad_account")))
			.all()
			.map((row) => row.campaignId);
		const current = new Set<bigint>();
		for (const id of ids) {
			const campaignId = await this.currentCampaignId(id);
			if (campaignId !== undefined) current.add(campaignId);
		}
		return [...current];
	},

	async listMembers(campaignId: bigint): Promise<CampaignMemberView[]> {
		return (await this.listMembersOf([campaignId])).get(campaignId) ?? [];
	},

	/** The members of each of these campaigns, as listMembers gives them, read in one pass. */
	async listMembersOf(campaignIds: readonly bigint[]): Promise<Map<bigint, CampaignMemberView[]>> {
		if (!campaignIds.length) return new Map();
		const db = await getDb();
		// Project only the chain fields needed by `judgedSitePage` instead of
		// loading and JSON-parsing full `submissions.data` blobs (WHOIS, kits,
		// emails, etc.) on every 5-minute watch refresh.
		const rows = db
			.select({
				member: campaignMembers,
				status: submissions.status,
				createdAt: submissions.createdAt,
				kind: submissions.kind,
				websiteUrl: sql<string | null>`CASE WHEN ${submissions.kind} = 'website' THEN json_extract(${submissions.data}, '$.website.url') END`,
				archiveUrl: sql<string | null>`CASE WHEN ${submissions.kind} = 'website' THEN json_extract(${submissions.data}, '$.website.archiveUrl') END`,
				analyzedRoute: sql<number | bigint | null>`CASE WHEN ${submissions.kind} = 'website' THEN json_extract(${submissions.data}, '$.website.analyzedRoute') END`,
				routesJson: sql<string | null>`CASE WHEN ${submissions.kind} = 'website' THEN json_extract(${submissions.data}, '$.website.routes') END`,
			})
			.from(campaignMembers)
			.innerJoin(submissions, eq(submissions.id, campaignMembers.submissionId))
			.where(inArray(campaignMembers.campaignId, [...campaignIds]))
			.orderBy(asc(submissions.createdAt), asc(submissions.id), asc(campaignMembers.reportId))
			.all();
		if (!rows.length) return new Map();
		const indicators = db
			.select()
			.from(campaignIndicators)
			.where(inArray(campaignIndicators.submissionId, rows.map((row) => row.member.submissionId)))
			.orderBy(asc(campaignIndicators.kind), asc(campaignIndicators.value))
			.all();
		const sites = reportSites(db, rows.map((row) => row.member.reportId));
		const indicatorsOf = Map.groupBy(indicators, memberKey);
		const members = new Map<bigint, CampaignMemberView[]>();
		for (const row of rows) {
			const { member } = row;
			const reported = sites.get(member.reportId) ?? { site: "", url: "" };
			let page: ReturnType<typeof judgedSitePage>;
			if (row.kind === "website") {
				let routes: WebsiteRoute[] | undefined;
				if (row.routesJson) {
					try {
						const parsed = JSON.parse(row.routesJson) as unknown;
						if (Array.isArray(parsed)) routes = parsed as WebsiteRoute[];
					} catch {
						routes = undefined;
					}
				}
				page = judgedSitePage(
					{
						url: row.websiteUrl ?? "",
						...(row.archiveUrl ? { archiveUrl: row.archiveUrl } : {}),
						...(routes ? { routes } : {}),
						...(row.analyzedRoute !== null ? { analyzedRoute: Number(row.analyzedRoute) } : {}),
					},
					reported.site,
				);
			}
			let list = members.get(member.campaignId);
			if (!list) {
				list = [];
				members.set(member.campaignId, list);
			}
			list.push({
				submissionId: member.submissionId,
				reportId: member.reportId,
				site: reported.site,
				joinedAt: member.joinedAt,
				url: page?.url ?? reported.url,
				...(page ? { page: { route: page.route, step: page.step } } : {}),
				status: row.status,
				createdAt: row.createdAt,
				indicators: indicatorsOf.get(memberKey(member)) ?? [],
			});
		}
		return members;
	},

	/** Current campaigns with a site first seen at or after `since`, newest first. */
	async listCampaignIdsSeenSince(since: Date): Promise<bigint[]> {
		const db = await getDb();
		return db.selectDistinct({ id: campaigns.id })
			.from(campaigns)
			.innerJoin(campaignMembers, eq(campaignMembers.campaignId, campaigns.id))
			.innerJoin(submissions, eq(submissions.id, campaignMembers.submissionId))
			.where(and(isNull(campaigns.mergedInto), gte(submissions.createdAt, since)))
			.orderBy(desc(campaigns.id))
			.all()
			.map((row) => row.id);
	},

	/**
	 * Subset of `reportIds` belonging to a campaign that had a confirmed
	 * member join after `since`.
	 */
	async activeCampaignReportIds(reportIds: readonly bigint[], since: Date): Promise<Set<bigint>> {
		const unique = [...new Set(reportIds)];
		if (!unique.length) return new Set();
		const db = await getDb();
		const memberships = db
			.select({ reportId: campaignMembers.reportId, campaignId: campaignMembers.campaignId })
			.from(campaignMembers)
			.where(inArray(campaignMembers.reportId, unique))
			.all();
		if (!memberships.length) return new Set();
		const campaignIds = [...new Set(memberships.map((row) => row.campaignId))];
		const activeCampaigns = new Set(
			db
				.selectDistinct({ campaignId: campaignMembers.campaignId })
				.from(campaignMembers)
				.innerJoin(submissions, eq(submissions.id, campaignMembers.submissionId))
				.innerJoin(abuseReports, eq(abuseReports.id, campaignMembers.reportId))
				.where(and(
					inArray(campaignMembers.campaignId, campaignIds),
					gt(campaignMembers.joinedAt, since),
					inArray(submissions.status, ["reported", "collected"]),
					ne(abuseReports.status, "canceled"),
				))
				.all()
				.map((row) => row.campaignId),
		);
		const activeReports = new Set<bigint>();
		for (const row of memberships) {
			if (activeCampaigns.has(row.campaignId)) activeReports.add(row.reportId);
		}
		return activeReports;
	},

	/** Every current campaign (not merged away) that has members, newest first. */
	async listCurrentCampaignIds(): Promise<bigint[]> {
		const db = await getDb();
		return db.selectDistinct({ id: campaigns.id })
			.from(campaigns)
			.innerJoin(campaignMembers, eq(campaignMembers.campaignId, campaigns.id))
			.where(isNull(campaigns.mergedInto))
			.orderBy(desc(campaigns.id))
			.all()
			.map((row) => row.id);
	},

	/** Current campaigns, most recently grown first. */
	async listCampaigns(limit = 200): Promise<CampaignSummary[]> {
		const db = await getDb();
		const rows = db
			.select({
				campaign: campaigns,
				memberCount: sql<number>`count(*)`,
				firstSeenAt: sql<number>`min(${submissions.createdAt})`,
				lastSeenAt: sql<number>`max(${submissions.createdAt})`,
			})
			.from(campaigns)
			.innerJoin(campaignMembers, eq(campaignMembers.campaignId, campaigns.id))
			.innerJoin(submissions, eq(submissions.id, campaignMembers.submissionId))
			.where(isNull(campaigns.mergedInto))
			.groupBy(campaigns.id)
			.orderBy(desc(sql`max(${submissions.createdAt})`))
			.limit(limit)
			.all();
		const campaignIds = rows.map((row) => row.campaign.id);
		const membersByCampaign = campaignIds.length ? await this.listMembersOf(campaignIds) : new Map<bigint, CampaignMemberView[]>();
		const allReportIds = [...new Set([...membersByCampaign.values()].flat().map((m) => m.reportId))];
		const routesByReport = new Map<bigint, Array<typeof abuseProviderRoutes.$inferSelect>>();
		if (allReportIds.length) {
			const allRoutes = db
				.select()
				.from(abuseProviderRoutes)
				.where(inArray(abuseProviderRoutes.reportId, allReportIds))
				.all();
			for (const route of allRoutes) {
				let list = routesByReport.get(route.reportId);
				if (!list) {
					list = [];
					routesByReport.set(route.reportId, list);
				}
				list.push(route);
			}
		}
		const mjpByCampaign = new Map<bigint, Array<typeof mjpSubmissions.$inferSelect>>();
		if (campaignIds.length) {
			const allMjp = db
				.select()
				.from(mjpSubmissions)
				.where(inArray(mjpSubmissions.campaignId, campaignIds))
				.orderBy(desc(mjpSubmissions.createdAt), desc(mjpSubmissions.id))
				.all();
			for (const sub of allMjp) {
				let list = mjpByCampaign.get(sub.campaignId);
				if (!list) {
					list = [];
					mjpByCampaign.set(sub.campaignId, list);
				}
				list.push(sub);
			}
		}

		const summaries: CampaignSummary[] = [];
		for (const row of rows) {
			const members = membersByCampaign.get(row.campaign.id) ?? [];
			const distinct = new Map<string, Set<string>>();
			const germanHostSet = new Set<string>();
			for (const indicator of members.flatMap((member) => member.indicators)) {
				if (indicator.kind === "origin_ip" && typeof indicator.evidence.country === "string" && indicator.evidence.country.toUpperCase() === "DE") {
					germanHostSet.add(indicator.value);
				}
				if (indicator.kind === "payment_receiver" && indicator.evidence.receiverKind === "iban") {
					const iban = typeof indicator.evidence.receiver === "string" ? indicator.evidence.receiver : indicator.value.replace(/^iban:/, "");
					if (iban.toUpperCase().startsWith("DE")) germanHostSet.add(`IBAN ${iban.slice(0, 8)}…`);
				}
				if (!indicator.links) continue;
				distinct.set(indicator.kind, (distinct.get(indicator.kind) ?? new Set()).add(indicator.value));
			}
			for (const member of members) {
				for (const route of routesByReport.get(member.reportId) ?? []) {
					if (route.providerRegistryKey.startsWith("authority:") || route.providerRegistryKey.startsWith("preservation:")) continue;
					const claim = routeInfrastructure(route);
					if (!claim) continue;
					const lead = providerLead(claim.name, claim.contact?.split("@")[1]?.toLowerCase());
					const isDe = claim.serverCountry === "DE" || claim.networkCountry === "DE" || lead?.country === "DE";
					if (isDe) germanHostSet.add(lead?.holder.de ?? claim.name);
				}
			}
			const grouped = groupMembersBySite(members);
			const mjpList = mjpByCampaign.get(row.campaign.id) ?? [];
			const latestMjp = mjpList[0];
			const mjpCaseRef = mjpList.find((s) => s.caseReference)?.caseReference ?? undefined;
			summaries.push({
				campaign: row.campaign,
				memberCount: grouped.length,
				firstSeenAt: new Date(Number(row.firstSeenAt)),
				lastSeenAt: new Date(Number(row.lastSeenAt)),
				linkingIndicators: Object.fromEntries([...distinct].map(([kind, values]) => [kind, values.size])),
				sampleUrls: [...new Set(grouped.map((group) => group.primary.url))].slice(0, 3),
				hasGermanServer: germanHostSet.size > 0,
				germanHosts: [...germanHostSet].slice(0, 4),
				...(latestMjp
					? {
							mjpSummary: {
								count: mjpList.length,
								latestStatus: latestMjp.status,
								...(latestMjp.remoteStatus ? { remoteStatus: latestMjp.remoteStatus } : {}),
								...(mjpCaseRef ? { caseReference: mjpCaseRef } : {}),
								authorityName: latestMjp.authorityName,
							},
						}
					: {}),
			});
		}
		return summaries;
	},

	async saveSiteFacts(member: CampaignMember, facts: { language: string | null; thumbnailArtifactId: bigint | null; blankCapture: boolean }) {
		const db = await getDb();
		const values = { submissionId: member.submissionId, reportId: member.reportId, ...facts, updatedAt: new Date() };
		await db.insert(campaignSiteFacts).values(values).onConflictDoUpdate({ target: [campaignSiteFacts.submissionId, campaignSiteFacts.reportId], set: values });
	},

	/** The stored facts of these members, in their order; a member never linked has none. */
	async listSiteFacts(members: readonly CampaignMember[]) {
		if (!members.length) return [];
		const db = await getDb();
		const rows = db.select().from(campaignSiteFacts).where(inArray(campaignSiteFacts.submissionId, members.map((member) => member.submissionId))).all();
		const byMember = new Map(rows.map((row) => [memberKey(row), row]));
		return members.flatMap((member) => byMember.get(memberKey(member)) ?? []);
	},

	/**
	 * Take retracted cases, and the members a retraction of some of a case's
	 * sites withdrew (its canceled reports, the reports it left), out of
	 * every campaign: their indicators and site facts go, and campaigns are
	 * regrouped without them in the same transaction (a campaign left empty
	 * stays, emptied, for its referrals). Returns the campaigns they were
	 * members of.
	 */
	async removeRetracted(retracted: { submissionIds: readonly bigint[]; members: readonly CampaignMember[] }): Promise<bigint[]> {
		if (!retracted.submissionIds.length && !retracted.members.length) return [];
		const db = await getDb();
		const ids = [...retracted.submissionIds];
		const anyOf = (table: typeof campaignMembers | typeof campaignIndicators | typeof campaignSiteFacts) => or(
			ids.length ? inArray(table.submissionId, ids) : undefined,
			...retracted.members.map((member) => and(eq(table.submissionId, member.submissionId), eq(table.reportId, member.reportId))),
		)!;
		const held = db.transaction((tx) => {
			const held = tx.selectDistinct({ campaignId: campaignMembers.campaignId }).from(campaignMembers).where(anyOf(campaignMembers)).all();
			tx.delete(campaignIndicators).where(anyOf(campaignIndicators)).run();
			tx.delete(campaignSiteFacts).where(anyOf(campaignSiteFacts)).run();
			recluster(tx);
			return held.map(({ campaignId }) => campaignId);
		}, { behavior: "immediate" });
		publicWithdrawal();
		return held;
	},

	/** Drop a member whose case no longer stands in the report (a collected host visited on its own after all). */
	async removeMember(member: CampaignMember): Promise<void> {
		(await getDb()).delete(campaignMembers).where(isMember(member)).run();
	},

	/**
	 * Every member's campaign and its indicators, with each member's site:
	 * the whole grouping as it stands, for comparing one rebuild with another.
	 */
	async snapshot(): Promise<{
		members: Array<CampaignMember & { campaignId: bigint; site: string }>;
		indicators: Array<CampaignMember & Pick<CampaignIndicator, "kind" | "value" | "links" | "evidence">>;
	}> {
		const db = await getDb();
		const rows = db.select({ submissionId: campaignMembers.submissionId, reportId: campaignMembers.reportId, campaignId: campaignMembers.campaignId }).from(campaignMembers).all();
		const sites = reportSites(db, rows.map((row) => row.reportId));
		const indicators = db
			.select({ submissionId: campaignIndicators.submissionId, reportId: campaignIndicators.reportId, kind: campaignIndicators.kind, value: campaignIndicators.value, links: campaignIndicators.links, evidence: campaignIndicators.evidence })
			.from(campaignIndicators)
			.all();
		return { members: rows.map((row) => ({ ...row, site: sites.get(row.reportId)?.site ?? "" })), indicators };
	},

	async memberCount(campaignId: bigint): Promise<number> {
		const db = await getDb();
		const rows = db.select({ reportId: campaignMembers.reportId }).from(campaignMembers).where(eq(campaignMembers.campaignId, campaignId)).all();
		if (!rows.length) return 0;
		const sites = reportSites(db, rows.map((row) => row.reportId));
		return new Set(rows.map((row) => campaignSiteKey({ reportId: row.reportId, site: sites.get(row.reportId)?.site ?? "" }))).size;
	},

	async saveDescription(campaignId: bigint, description: { title: string; summary: string; siteCount: number }) {
		const db = await getDb();
		await db.update(campaigns)
			.set({ title: description.title, summary: description.summary, summarySiteCount: description.siteCount, updatedAt: new Date() })
			.where(eq(campaigns.id, campaignId));
	},

	async saveVisitorGuidance(campaignId: bigint, guidance: VisitorGuidance) {
		const db = await getDb();
		await db.update(campaigns).set({ visitorGuidance: guidance }).where(eq(campaigns.id, campaignId));
	},
};
