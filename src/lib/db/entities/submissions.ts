import { and, desc, eq, inArray, isNotNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { getDb, type DbExecutor } from "../index";
import { guardedWrite, type WriteGuard } from "../guard";
import { abuseReports } from "../../abuse/schema";
import { correctionHistory } from "../../abuse/retraction/history";
import { activeJobByDedupeKey } from "../../abuse/persistence/jobs";
import { emailJobKey, queueEmailIn } from "../../mail/queue";
import { emailSourceRef } from "../../mail/input";
import { analysisRuns, submissions, type Submission, type SubmissionData, type SubmissionKind, type SubmissionStatus } from "../schema";
import { generateId } from "../ids";
import type { ReporterMetadata } from "../../http/reporter_headers";
import { caseReportedAs, type ReportedAs } from "../../submissions/finding";
import type { XPost } from "../../x_ads/post";

/** The URL of a website case, the subject of an email; null when it has none. */
function titleOf(data: SubmissionData): string | null {
	const title = data.kind === "website" ? data.website.url : data.email?.subject;
	return title ? title : null;
}

/** What the public list names a case by: its URL or the email's subject, else its dedupe key. */
export function submissionTitle(data: SubmissionData, dedupeKey: string): string {
	return titleOf(data) ?? dedupeKey;
}

/** What a case would be reported for, by what its data found (`caseReportedAs`); stored as `reported_as`. */
export function submissionReportedAs(data: SubmissionData, status?: SubmissionStatus): ReportedAs | null {
	return caseReportedAs(data, status) ?? null;
}

/**
 * One tile of the public list as `listTiles` reads it: the tile's newest case
 * with what the tile counts. A tile is a campaign (`campaignId`), else a site
 * group's cases, else one case.
 */
export type SubmissionTileRow = {
	id: bigint;
	kind: SubmissionKind;
	status: SubmissionStatus;
	createdAt: Date;
	title: string | null;
	reportedAs: ReportedAs | null;
	siteGroup: string | null;
	campaignId: bigint | null;
	/** The tile's cases of the listed statuses: all, running, queued. */
	matchedCount: number;
	runningCount: number;
	queuedCount: number;
	/** The campaign's member sites and their cases, and the site group they share, when one. */
	campaignSiteCount: number | null;
	campaignHostCount: number | null;
	campaignDomain: string | null;
};

type RawTileRow = {
	id: bigint;
	kind: SubmissionKind;
	status: SubmissionStatus;
	created_at: bigint;
	title: string | null;
	reported_as: ReportedAs | null;
	site_group: string | null;
	campaign_id: bigint | null;
	matched_count: bigint;
	running_count: bigint;
	queued_count: bigint;
	site_count: bigint | null;
	host_count: bigint | null;
	group_count: bigint | null;
	only_group: string | null;
};

const nullableNumber = (value: bigint | null) => (value === null ? null : Number(value));

/** Escape `%`, `_`, and `\` for a case-insensitive SQLite `LIKE ... ESCAPE '\'` pattern. */
function likePattern(query: string): string {
	return `%${query.toLowerCase().replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

/**
 * A case's place in the list as one value that sorts as (creation time, id):
 * both zero-padded to their widest (13 digits of milliseconds last until 2286,
 * 19 hold any positive 64-bit id), so max() finds a tile's newest case and a
 * comparison pages past one.
 */
function newestKey(createdAt: SQL, id: SQL): SQL {
	return sql`printf('%013d%019d', ${createdAt}, ${id})`;
}

export type CreateSubmission = ReporterMetadata & {
	kind: SubmissionKind;
	source?: string;
	data: SubmissionData;
	dedupeKey: string;
	status?: SubmissionStatus;
	info?: string;
	id?: bigint;
	siteGroup?: string | null;
};

export class SubmissionsEntity {
	static async create(params: CreateSubmission): Promise<bigint> {
		const db = await getDb();
		return db.transaction((tx) => this.createIn(tx, params), { behavior: "immediate" });
	}

	/** Resolve one case in the same write as its input and any jobs. A failed analysis still owns its evidence and history. */
	static createIn(tx: DbExecutor, params: CreateSubmission): bigint {
		const existing = tx.select({
			id: submissions.id,
			status: submissions.status,
			reporterIp: submissions.reporterIp,
			reporterCountry: submissions.reporterCountry,
			reporterHeaders: submissions.reporterHeaders,
		}).from(submissions).where(eq(submissions.dedupeKey, params.dedupeKey)).get();
		if (existing) {
			// A later web submission can fill gaps left by internal intake, never replace the first reporter.
			const metadata: Partial<typeof submissions.$inferInsert> = {};
			if (!existing.reporterIp && params.reporterIp) metadata.reporterIp = params.reporterIp;
			if (!existing.reporterCountry && params.reporterCountry) metadata.reporterCountry = params.reporterCountry;
			if (!existing.reporterHeaders && params.reporterHeaders) metadata.reporterHeaders = params.reporterHeaders;
			if (Object.keys(metadata).length > 0) {
				tx.update(submissions).set({ ...metadata, updatedAt: new Date() }).where(eq(submissions.id, existing.id)).run();
			}
			if (existing.status === "failed" && this.hasReport(tx, existing.id)) this.reconcileReport(tx, existing.id);
			return existing.id;
		}

		const id = params.id ?? generateId();
		const status = params.status ?? "running";
		tx.insert(submissions).values({
			...params,
			id,
			status,
			title: submissionTitle(params.data, params.dedupeKey),
			reportedAs: submissionReportedAs(params.data, status),
			updatedAt: new Date(),
		}).run();
		return id;
	}

	/** The report may have committed just before an interrupted analysis wrote its verdict. */
	static hasReport(tx: DbExecutor, submissionId: bigint): boolean {
		return !!tx.select({ id: abuseReports.id }).from(abuseReports).where(eq(abuseReports.submissionId, submissionId)).get();
	}

	/** Preserve the receipt. An interrupted email can still have links to hand off after its report committed. */
	private static reconcileReport(tx: DbExecutor, id: bigint): void {
		const saved = tx.select({ id: submissions.id, data: submissions.data, reporterIp: submissions.reporterIp, source: submissions.source })
			.from(submissions).where(eq(submissions.id, id)).get()!;
		if (saved.data.kind === "email" && !saved.data.email?.linkedWebsites && (saved.data.email || emailSourceRef(tx, id))) {
			this.updateIn(tx, id, { status: "queued", info: "Restoring links from the reported email." });
			queueEmailIn(tx, saved);
		} else {
			this.updateIn(tx, id, { status: "reported", reportedAs: submissionReportedAs(saved.data, "reported"), info: null });
		}
	}

	/** Fail only orphaned emails with no recoverable source. Jobs, even expired ones, belong to lease recovery. */
	static async failRunningEmails() {
		const db = await getDb();
		return db.transaction((tx) => {
			const pending = tx.select({ id: submissions.id, source: submissions.source, reporterIp: submissions.reporterIp })
				.from(submissions).where(and(eq(submissions.kind, "email"), inArray(submissions.status, ["running", "queued"]))).all();
			const failed: Array<{ id: bigint }> = [];
			for (const item of pending) {
				const { id } = item;
				if (activeJobByDedupeKey(tx, emailJobKey(id))) continue;
				this.failRunningAnalysisRunsIn(tx, id, "The email analysis was interrupted before its worker recorded an outcome.");
				if (this.hasReport(tx, id)) {
					this.reconcileReport(tx, id);
					continue;
				}
				if (emailSourceRef(tx, id)) {
					queueEmailIn(tx, item);
					continue;
				}
				const info = "Interrupted before the original email was saved. Submit it again to recover this case.";
				tx.update(submissions).set({ status: "failed", info, reportedAs: null, updatedAt: new Date() })
					.where(eq(submissions.id, id)).run();
				failed.push({ id });
			}
			return failed;
		}, { behavior: "immediate" });
	}

	/** Fail a case's analysis runs that are still marked running: their process is gone. */
	static async failRunningAnalysisRuns(submissionId: bigint, info: string) {
		this.failRunningAnalysisRunsIn(await getDb(), submissionId, info);
	}

	static failRunningAnalysisRunsIn(tx: DbExecutor, submissionId: bigint, info: string) {
		tx.update(analysisRuns).set({ status: "failed", data: { lastError: info, failedAt: new Date().toISOString() } })
			.where(and(eq(analysisRuns.submissionId, submissionId), eq(analysisRuns.status, "running"))).run();
	}

	/** Update a case; a new `data`, `status` (for emails), or `dedupeKey` brings its `title` and `reportedAs` along. */
	static async update(id: bigint, values: Partial<typeof submissions.$inferInsert>, assertCurrent?: WriteGuard) {
		await guardedWrite(assertCurrent, (tx) => this.updateIn(tx, id, values));
	}

	static updateIn(db: DbExecutor, id: bigint, values: Partial<typeof submissions.$inferInsert>) {
		const derived: SQLiteUpdateSetSource<typeof submissions> = {};
		if (!("reportedAs" in values)) {
			if (values.data && values.status !== undefined) {
				derived.reportedAs = submissionReportedAs(values.data, values.status);
			} else if (values.data) {
				derived.reportedAs = values.data.kind === "email"
					? sql`CASE WHEN ${submissions.status} = 'reported' THEN 'phishing' ELSE NULL END`
					: submissionReportedAs(values.data);
			} else if (values.status !== undefined) {
				const emailReportedAs = values.status === "reported" ? "phishing" : null;
				derived.reportedAs = sql`CASE WHEN ${submissions.kind} = 'email' THEN ${emailReportedAs} ELSE ${submissions.reportedAs} END`;
			}
		}
		if ((values.data || values.dedupeKey) && !("title" in values)) {
			const dedupeKey: SQL | string = values.dedupeKey ?? sql`${submissions.dedupeKey}`;
			// A new dedupe key alone renames only a case named by its key: read its stored URL or subject.
			derived.title = values.data
				? titleOf(values.data) ?? dedupeKey
				: sql`coalesce(nullif(json_extract(${submissions.data}, '$.website.url'), ''), nullif(json_extract(${submissions.data}, '$.email.subject'), ''), ${dedupeKey})`;
		}
		// A case's X posts are reporter input, like its URL: a visit's write of the case's data keeps them.
		if (values.data?.kind === "website" && !values.data.website.xPosts) {
			const written = JSON.stringify(values.data);
			derived.data = sql`CASE WHEN json_type(${submissions.data}, '$.website.xPosts') = 'array' THEN json_set(${written}, '$.website.xPosts', json(json_extract(${submissions.data}, '$.website.xPosts'))) ELSE ${written} END`;
		}
		db
			.update(submissions)
			.set({ ...values, ...derived, updatedAt: new Date() })
			.where(eq(submissions.id, id)).run();
	}

	/** Withhold withdrawn reports and unverified sign-ins from the sitemap. */
	static async listSitemapEntries(limit: number) {
		const db = await getDb();
		const history = correctionHistory(db);
		const withdrawn = db.select({ id: sql`cast(${history.submissionId} as integer)` }).from(history).where(isNotNull(history.submissionId));
		return db
			.select({ id: submissions.id, createdAt: submissions.createdAt, updatedAt: submissions.updatedAt })
			.from(submissions)
			.where(and(ne(submissions.status, "retracted"), ne(submissions.status, "review"), notInArray(submissions.id, withdrawn)))
			.orderBy(desc(submissions.createdAt))
			.limit(limit);
	}

	/**
	 * One page of the public list's tiles, newest first, each placed where its
	 * newest case is. The cases of a campaign are one tile; a case in no
	 * campaign joins the campaign whose members all share its site group (a
	 * host still queued beside its reported domain), else its site group's
	 * tile. Only cases of `statuses` count (every status when absent). Tiles
	 * whose newest case is older than `before` (creation time, then id) follow
	 * the previous page with no gaps or repeats. Without `query`, reads only
	 * the columns of `submissions_list_covering_idx`, never a case's data.
	 */
	static async listTiles(params: { limit: number; before?: { createdAt: Date; id: bigint }; statuses?: readonly SubmissionStatus[]; query?: string }): Promise<SubmissionTileRow[]> {
		const { before, statuses } = params;
		if (statuses?.length === 0) return [];
		const db = await getDb();
		const trimmedQuery = params.query?.trim().slice(0, 200) || undefined;
		const pattern = trimmedQuery ? likePattern(trimmedQuery) : undefined;
		const conditions: SQL[] = [];
		if (statuses) conditions.push(sql`s.status in (${sql.join(statuses.map((status) => sql`${status}`), sql`, `)})`);
		if (pattern) {
			conditions.push(sql`(
				cast(s.id as text) like ${pattern} escape '\\'
				or lower(coalesce(s.title, '')) like ${pattern} escape '\\'
				or lower(coalesce(s.site_group, '')) like ${pattern} escape '\\'
				or lower(coalesce(c.title, '')) like ${pattern} escape '\\'
				or (s.kind = 'email' and json_valid(s.data) and lower(coalesce(json_extract(s.data, '$.email.from'), '')) like ${pattern} escape '\\')
				or (s.kind = 'website' and json_valid(s.data) and (
					lower(coalesce(json_extract(s.data, '$.website.archiveUrl'), '')) like ${pattern} escape '\\'
					or (
						json_type(s.data, '$.website.routes') = 'array'
						and exists (
							select 1
							from json_each(s.data, '$.website.routes') as r,
								json_each(coalesce(json_extract(r.value, '$.siteAssessments'), '[]')) as sa
							where lower(coalesce(json_extract(sa.value, '$.impersonatedBrand.name'), '')) like ${pattern} escape '\\'
						)
					)
				))
			)`);
		}
		const filteredWhere = conditions.length ? sql`where ${sql.join(conditions, sql` and `)}` : sql``;
		const fromSubmissions = pattern
			? sql`from submissions as s left join direct as d on d.submission_id = s.id left join campaigns as c on c.id = d.campaign_id`
			: sql`from submissions as s indexed by submissions_list_covering_idx left join direct as d on d.submission_id = s.id`;
		const beforeFilter = before ? sql`where t.newest < ${newestKey(sql`${before.createdAt.getTime()}`, sql`${before.id}`)}` : sql``;
		// Without a search query, both lookups of submissions are forced onto covering
		// indexes: SQLite without statistics would read the rows, and a row's columns
		// after its (large) data are only reached through the data's overflow pages.
		const rows = db.all<RawTileRow>(sql`
			with direct as materialized (
				-- A case is a member once per confirmed site; it stands for the campaign of its first site (the bare column of min()).
				select submission_id, campaign_id, min(report_id) from campaign_members group by submission_id
			),
			filtered as materialized (
				select s.id, s.kind, s.status, s.created_at, s.site_group, s.title, s.reported_as, d.campaign_id as direct_campaign_id
				${fromSubmissions}
				${filteredWhere}
			),
			campaign_info as materialized (
				select cm.campaign_id, count(*) as site_count, count(distinct cm.submission_id) as host_count,
					count(distinct m.site_group) as group_count, min(m.site_group) as only_group
				from campaign_members as cm
				join submissions as m indexed by submissions_id_site_group_idx on m.id = cm.submission_id
				where cm.campaign_id in (select direct_campaign_id from filtered where direct_campaign_id is not null)
				group by cm.campaign_id
			),
			domain_campaigns as (
				select only_group as site_group, min(campaign_id) as campaign_id
				from campaign_info
				where group_count = 1 and only_group is not null
				group by only_group
			),
			keyed as (
				select f.*, coalesce(f.direct_campaign_id, dc.campaign_id) as campaign_id
				from filtered as f
				left join domain_campaigns as dc on f.direct_campaign_id is null and dc.site_group = f.site_group
			),
			tiles as (
				-- The only max() of the query: the bare columns are those of the tile's newest case.
				select k.id, k.kind, k.status, k.created_at, k.title, k.reported_as, k.site_group, k.campaign_id,
					max(${newestKey(sql`k.created_at`, sql`k.id`)}) as newest,
					count(*) as matched_count,
					sum(k.status = 'running') as running_count,
					sum(k.status = 'queued') as queued_count
				from keyed as k
				-- A tile is its campaign, else its site group, else the case alone.
				group by k.campaign_id, iif(k.campaign_id is null, k.site_group, null), iif(k.campaign_id is null and k.site_group is null, k.id, null)
			)
			select t.id, t.kind, t.status, t.created_at, t.title, t.reported_as, t.site_group, t.campaign_id,
				t.matched_count, t.running_count, t.queued_count,
				ci.site_count, ci.host_count, ci.group_count, ci.only_group
			from tiles as t
			left join campaign_info as ci on ci.campaign_id = t.campaign_id
			${beforeFilter}
			order by t.newest desc
			limit ${params.limit}
		`);
		return rows.map((row) => ({
			id: row.id,
			kind: row.kind,
			status: row.status,
			createdAt: new Date(Number(row.created_at)),
			title: row.title,
			reportedAs: row.reported_as,
			siteGroup: row.site_group,
			campaignId: row.campaign_id,
			matchedCount: Number(row.matched_count),
			runningCount: Number(row.running_count),
			queuedCount: Number(row.queued_count),
			campaignSiteCount: nullableNumber(row.site_count),
			campaignHostCount: nullableNumber(row.host_count),
			campaignDomain: row.group_count === 1n ? row.only_group : null,
		}));
	}

	/** How many submissions have each status; a status no submission has is absent. */
	static async countByStatus() {
		const db = await getDb();
		return db
			.select({ status: submissions.status, count: sql<number>`count(*)` })
			.from(submissions)
			.groupBy(submissions.status);
	}

    static async get(id: bigint) {
        const db = await getDb();
        const [row] = await db.select().from(submissions).where(eq(submissions.id, id));
        return row;
    }

	/** The cases of these ids, in no particular order; unknown ids are left out. */
	static async getMany(ids: readonly bigint[]) {
		const db = await getDb();
		return db.select().from(submissions).where(inArray(submissions.id, [...ids])).all();
	}

	/** The website cases of a site group, oldest first. */
	static async listSiteGroupCases(siteGroup: string) {
		const db = await getDb();
		return db.select().from(submissions)
			.where(and(eq(submissions.kind, "website"), eq(submissions.siteGroup, siteGroup)))
			.orderBy(submissions.createdAt)
			.all();
	}

	/** Website cases that wait for a visit: queued or running, or failed with an automatic retry scheduled. */
	static async listAwaitingWebsiteVisits() {
		const db = await getDb();
		return db
			.select()
			.from(submissions)
			.where(and(
				eq(submissions.kind, "website"),
				or(
					inArray(submissions.status, ["queued", "running"]),
					and(eq(submissions.status, "failed"), sql`json_extract(${submissions.data}, '$.website.autoRetry.nextAttemptAt') is not null`),
				),
			))
			.orderBy(submissions.createdAt)
			.all();
	}

	/**
	 * Set one field of a website submission's data in place, so a slow job
	 * never writes back what others changed meanwhile. A route's funnel
	 * verdict changes what the case is reported for: `reportedAs` follows it
	 * in the same transaction.
	 */
	static async setWebsiteField(id: bigint, field: "urlscanKit" | "accessGate" | `routes[${number}].funnel`, value: unknown) {
		const db = await getDb();
		db.transaction((tx) => {
			const row = tx
				.update(submissions)
				.set({ data: sql`json_set(${submissions.data}, ${`$.website.${field}`}, json(${JSON.stringify(value)}))`, updatedAt: new Date() })
				.where(eq(submissions.id, id))
				.returning({ data: submissions.data })
				.get();
			if (row && field.endsWith(".funnel")) tx.update(submissions).set({ reportedAs: submissionReportedAs(row.data) }).where(eq(submissions.id, id)).run();
		}, { behavior: "immediate" });
	}

	/**
	 * Add an X post to a website case's `xPosts`, once per post: what X
	 * showed when the post was read last is kept. Returns the case's posts.
	 */
	static async addWebsiteXPost(id: bigint, post: XPost): Promise<XPost[]> {
		const db = await getDb();
		return db.transaction((tx) => {
			const row = tx.select({ data: submissions.data }).from(submissions).where(eq(submissions.id, id)).get();
			if (row?.data.kind !== "website") throw new Error(`Submission ${id.toString()} is no website case.`);
			const posts = [...(row.data.website.xPosts ?? []).filter((known) => known.postId !== post.postId), post];
			tx.update(submissions)
				.set({ data: sql`json_set(${submissions.data}, '$.website.xPosts', json(${JSON.stringify(posts)}))`, updatedAt: new Date() })
				.where(eq(submissions.id, id))
				.run();
			return posts;
		}, { behavior: "immediate" });
	}

	/** Reported website cases that keep X posts: what advertised a confirmed site. */
	static async listReportedWithXPosts(): Promise<Submission[]> {
		const db = await getDb();
		return db.select().from(submissions)
			.where(and(eq(submissions.kind, "website"), eq(submissions.status, "reported"), sql`json_type(${submissions.data}, '$.website.xPosts') = 'array'`))
			.orderBy(submissions.createdAt)
			.all();
	}

	/** Whether any website case keeps the X post `postId`. */
	static async hasXPost(postId: string): Promise<boolean> {
		const db = await getDb();
		const row = db.select({ id: submissions.id }).from(submissions)
			.where(and(
				eq(submissions.kind, "website"),
				sql`exists (select 1 from json_each(${submissions.data}, '$.website.xPosts') where json_extract(value, '$.postId') = ${postId})`,
			))
			.limit(1)
			.get();
		return Boolean(row);
	}

	/** The submission a dedupe key already belongs to, e.g. a website's site. */
	static async findIdByDedupeKey(dedupeKey: string): Promise<bigint | undefined> {
		const db = await getDb();
		const [row] = await db.select({ id: submissions.id }).from(submissions).where(eq(submissions.dedupeKey, dedupeKey)).limit(1);
		return row?.id;
	}

	/** The exact IMAP item, never another attachment in the same envelope. */
	static findEmailBySource(db: DbExecutor, source: string): bigint | undefined {
		return db.select({ id: submissions.id }).from(submissions)
			.where(and(eq(submissions.kind, "email"), eq(submissions.source, source))).get()?.id;
	}

    /** Submissions created from any of the exact `sources`, newest first (e.g. redirector-watch follow-ups). */
    static async listBySources(sources: readonly string[]) {
        const unique = [...new Set(sources.filter(Boolean))];
        if (!unique.length) return [];
        const db = await getDb();
        return db
            .select()
            .from(submissions)
            .where(inArray(submissions.source, unique))
            .orderBy(desc(submissions.createdAt), desc(submissions.id))
            .all();
    }
}
