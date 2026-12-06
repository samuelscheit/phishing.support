import { InferSelectModel, sql } from "drizzle-orm";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { abuseReports, abuseTargets } from "../abuse/schema";
import { sqliteBigint, sqliteInteger, sqliteTimestamp } from "../db/sqlite_types";
import type { PageFingerprints } from "../website/page_fingerprint";
import type { SiteHosting } from "./hosting";

/**
 * What one visit to a reported site found, and with it which layer of the
 * site's infrastructure acted on it (see `siteCheckLayer`):
 *
 * - `online`: the site's own host answered, whatever the HTTP status, with a
 *   page of its own (kits serve live pages with 403, 404 or 500).
 * - `redirected`: the site sent the visit to another registrable domain. A kit
 *   cloaking a non-victim and a site that moved look alike, so it is not down.
 * - `unreachable`: no HTTP answer (timeout, refused connection, TLS failure),
 *   or only a bare gateway or server error page (or an empty 5xx).
 *   Servers fail for many reasons; only repeated it counts as down.
 * - `persistently_unreachable`: `unreachable` once the target's checks show
 *   it unbroken long enough to be a takedown (`persistentlyUnreachable`).
 *   Derived by `checkReportedSite` from the target's earlier checks, never by
 *   a visit alone.
 * - `removed`: the host deleted the site: its CNAME target or platform tenant
 *   is gone (NXDOMAIN), a platform's or bare server's not-found page answers
 *   (by its content, never its status), or an empty 404, 410 or 451.
 * - `host_suspended`: the hosting provider's suspension page.
 * - `cdn_blocked`: the CDN's phishing interstitial in front of the site.
 * - `backend_down`: the site answers, but every host it sends stolen data to
 *   (its exfiltration backends and data drops, each reported and checked on
 *   its own) is down: the kit is a shell that can no longer harvest. Derived
 *   by `checkReportedSite`, never by a visit alone.
 * - `parked`: a parking or for-sale page replaced the site.
 * - `domain_suspended`: the registry or registrar put the domain on hold.
 * - `domain_gone`: the domain no longer resolves (NXDOMAIN).
 */
export const siteCheckStates = [
	"online",
	"redirected",
	"unreachable",
	"persistently_unreachable",
	"removed",
	"host_suspended",
	"cdn_blocked",
	"parked",
	"domain_suspended",
	"domain_gone",
	"backend_down",
] as const;
export type SiteCheckState = (typeof siteCheckStates)[number];

/**
 * The states that say a provider neutralized the site, which a cloaking kit
 * cannot fake: none follows from an HTTP status. The registry's hold or
 * deletion and the host's suspension page take the site away;
 * `cdn_blocked` is the CDN's own interstitial, served by the CDN in front of
 * the origin and identified by its `cf-ray` header and its page, so it is
 * the CDN acting, not the kit; `backend_down` means the hosts that received
 * the stolen data were taken down, so the page left harvests nothing;
 * `persistently_unreachable` is a site that has not answered for days on
 * end, which no outage or cloaking that still wants victims lasts.
 * `removed` and `parked` are left out: a payload host shows a browser's
 * visit a not-found or parking page while it serves its command-line
 * downloaders.
 */
export const TAKEN_DOWN_STATES: readonly SiteCheckState[] = ["domain_suspended", "domain_gone", "host_suspended", "cdn_blocked", "backend_down", "persistently_unreachable"];

/** One liveness check of a reported site, kept forever as the takedown record of its target. */
export const siteChecks = sqliteTable(
	"site_checks",
	{
		id: sqliteBigint("id").primaryKey(),
		reportId: sqliteBigint("report_id")
			.notNull()
			.references(() => abuseReports.id, { onDelete: "cascade" }),
		targetId: sqliteBigint("target_id")
			.notNull()
			.references(() => abuseTargets.id, { onDelete: "cascade" }),
		/** The reported address that was visited. */
		url: text("url").notNull(),
		state: text("state", { enum: siteCheckStates }).notNull(),
		httpStatus: sqliteInteger("http_status"),
		/** Where the visit ended after redirects. */
		finalUrl: text("final_url"),
		resolvedAddresses: text("resolved_addresses", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
		/** The networks of `resolvedAddresses` and the server that answered; null on checks made before it was recorded. */
		hosting: text("hosting", { mode: "json" }).$type<SiteHosting>(),
		/** The domain's RDAP status values (`client hold`, `server hold`, …). */
		domainStatuses: text("domain_statuses", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
		/** The fingerprints of the page the visit got, whatever its state, as the server sent it; null when it got none worth one. */
		pageFingerprints: text("page_fingerprints", { mode: "json" }).$type<PageFingerprints>(),
		/** What decided the state, in plain words: the matched page signature or the network error. */
		detail: text("detail"),
		checkedAt: sqliteTimestamp("checked_at").notNull(),
	},
	(table) => [index("site_checks_target_checked_idx").on(table.targetId, table.checkedAt), index("site_checks_report_checked_idx").on(table.reportId, table.checkedAt)],
);
export type SiteCheck = InferSelectModel<typeof siteChecks>;
