import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { recordedVisitLog, SiteVisitBrowser, SiteVisitTimeline } from "./SiteVisitPanel";
import type { LiveControl } from "./live_visit/live_state";
import type { LiveFrame, LiveVisit } from "./live_visit/useLiveVisit";
import type { WebsiteVisitRecord } from "@/lib/website/types";
import { pageTitle } from "@/lib/website/visit/visit";
import { SubmissionTakedownCard } from "@/app/submissions/[id]/_components/StatusPanels";
import type { SubmissionReport } from "@/lib/submissions/details";

const FRAME: LiveFrame = { src: "blob:frame", url: "https://kit.example/login", width: 1280, height: 800 };

function liveVisit(control: Partial<LiveControl> | undefined, frame: LiveFrame | null = null): LiveVisit {
	return {
		submissionId: "case",
		entries: [],
		...(control ? { control: { run: "r1", seq: 1, mode: "loading", tabs: [], fakeValues: {}, agentRunning: false, ...control } } : {}),
		finished: false,
		live: Boolean(control) && control?.mode !== "ended",
		frame,
		you: false,
		connected: true,
		setQuality: () => undefined,
	};
}

const browser = (visit: LiveVisit, running = true) => renderToStaticMarkup(<SiteVisitBrowser running={running} pages={[]} live={visit} fallbackUrl="https://kit.example/" />);
const timeline = (visit: LiveVisit) => renderToStaticMarkup(<SiteVisitTimeline running visit={undefined} live={visit} pageCount={0} />);

describe("the case's browser while the site loads", () => {
	test("before the first frame: what happens, else that it waits for the browser", () => {
		const html = browser(liveVisit({ status: "Starting browser via residential exit…" }));
		expect(html).toContain("Starting browser via residential exit…");
		expect(html).toContain("animate-spin");
		expect(html).not.toContain("Waiting for the browser…");
		expect(browser(liveVisit(undefined))).toContain("Waiting for the browser…");
		expect(browser(liveVisit({ mode: "loading" }))).toContain("Waiting for the browser…");
		// A visit that is not running says why nothing shows, not what loads.
		expect(browser(liveVisit({ status: "Starting browser via residential exit…" }), false)).toContain("No screenshot of this page.");
	});

	test("with a frame: the live picture at once, with what happens over it, until the agent walks", () => {
		const loading = browser(liveVisit({ status: "Loading page via Tor exit…" }, FRAME));
		expect(loading).toContain('src="blob:frame"');
		expect(loading).toContain("Open live view");
		expect(loading).toContain("Loading page via Tor exit…");
		expect(loading).toMatch(/role="status"[^>]*><p[^>]*>.*<span class="min-w-0 break-words">Loading page via Tor exit…<\/span><\/p><\/div>/);
		expect(loading).not.toContain("line-clamp-");
		expect(loading).toContain("Open the live view to watch the site load in full screen");
		expect(browser(liveVisit({}, FRAME))).toContain("Loading the site…");

		const walking = browser(liveVisit({ mode: "agent", agentRunning: true }, FRAME));
		expect(walking).toContain('src="blob:frame"');
		expect(walking).toContain("take over the browser or message the agent");
		expect(walking).not.toContain("Loading the site…");
		expect(walking).not.toContain("animate-spin");
	});

	test("a finished visit says when it loaded the site again because the page had left it before the walk", () => {
		const visit = { outcome: "completed", actions: [], accessSteps: [], dataSent: [], downloadFailures: [] } satisfies WebsiteVisitRecord;
		const finished = (record: WebsiteVisitRecord) => renderToStaticMarkup(<SiteVisitTimeline running={false} visit={record} live={liveVisit(undefined)} pageCount={1} />);
		expect(finished({ ...visit, reloadedFrom: "https://kit.example/wp-blog.html" })).toContain("The page had left the site before the walk; the visit loaded <span class=\"break-all font-mono\">https://kit.example/wp-blog.html</span> again and walked from there.");
		expect(finished(visit)).not.toContain("loaded");
	});

	test("a finished visit's log shows each page it captured where it began among the actions", () => {
		const visit = {
			outcome: "completed",
			actions: [
				{ kind: "click", text: "clicked button \"Login Admin\"", actor: "agent", at: "2026-11-28T20:41:54.000Z" },
				{ kind: "type", text: "typed into textbox \"Password\"", actor: "agent", at: "2026-11-28T20:42:11.000Z" },
				{ kind: "click", text: "clicked button \"Login\"", actor: "agent", at: "2026-11-28T20:42:18.000Z" },
			],
			pages: [
				{ url: "https://wrapper.example/", title: "Dashboard", at: "2026-11-28T20:41:56.000Z" },
				{ url: "https://wrapper.example/", at: "2026-11-28T20:42:13.000Z" },
				{ url: "https://wrapper.example/", at: "2026-11-28T20:42:21.000Z" },
			],
			accessSteps: [], dataSent: [], downloadFailures: [],
		} satisfies WebsiteVisitRecord;
		expect(recordedVisitLog(visit).map((entry) => (entry.kind === "action" ? entry.text : entry.kind))).toEqual([
			"clicked button \"Login Admin\"", "step", "typed into textbox \"Password\"", "step", "clicked button \"Login\"", "step",
		]);
		// A record without times lists its pages after its actions.
		expect(recordedVisitLog({ ...visit, actions: visit.actions.map(({ kind, text, actor }) => ({ kind, text, actor })) }).map((entry) => entry.kind)).toEqual(["action", "action", "action", "step", "step", "step"]);
		const html = renderToStaticMarkup(<SiteVisitTimeline running={false} visit={visit} live={liveVisit(undefined)} pageCount={4} />);
		expect(html).toContain("Captured the page on <span class=\"font-mono\">wrapper.example</span><span class=\"text-muted-foreground\"> · Dashboard</span>");
		expect(html).toContain("clicked button &quot;Login Admin&quot;");
	});

	test("the timeline says what happens until the agent's first step", () => {
		expect(timeline(liveVisit({ status: "Residential exit failed (timeout), trying Tor exit…" }))).toContain("Residential exit failed (timeout), trying Tor exit…");
		expect(timeline(liveVisit({ mode: "agent", agentRunning: true }))).toContain("The agent is starting…");
		const stepped = { ...liveVisit({ status: "Loading page via Tor exit…" }), entries: [{ kind: "step" as const, url: "https://kit.example/", title: "Sign in" }] };
		expect(timeline(stepped)).not.toContain("Loading page via Tor exit…");
	});

	test("decodes HTML entities in captured page titles and avoids double-escaping stored titles in the visit log", () => {
		expect(pageTitle(Buffer.from("<html><head><title>Mole · Native macOS app · Apple Silicon &amp; Intel</title></head></html>"))).toBe("Mole · Native macOS app · Apple Silicon & Intel");
		const visit = {
			outcome: "completed",
			actions: [],
			pages: [{ url: "https://macmole.fit/", title: "Mole · Native macOS app · Apple Silicon &amp; Intel", at: "2026-12-09T11:09:05.619Z" }],
			accessSteps: [], dataSent: [], downloadFailures: [],
		} satisfies WebsiteVisitRecord;
		const html = renderToStaticMarkup(<SiteVisitTimeline running={false} visit={visit} live={liveVisit(undefined)} pageCount={2} />);
		expect(html).toContain("Apple Silicon &amp; Intel");
		expect(html).not.toContain("&amp;amp;");
	});

	test("takedown card explains investigating and resolving states instead of reporting 0 providers", () => {
		const report = (status: string): SubmissionReport => ({
			id: 1n,
			submissionId: 2n,
			primary: true,
			subject: "site",
			target: "macmole.fit",
			joinedCases: [],
			description: "Malware",
			allegationCategory: "malware",
			status,
			createdAt: new Date("2026-12-09T11:10:58.077Z"),
			updatedAt: new Date("2026-12-09T11:10:58.077Z"),
			routes: [],
			artifacts: [],
			hostMoves: [],
			latestCheck: null,
			siteEscalation: [],
			viewedAt: new Date("2026-12-09T11:23:52.305Z"),
		});
		const investigatingHtml = renderToStaticMarkup(
			<SubmissionTakedownCard reports={[report("investigating")]} reportCount={1} joinedCases={[]} onShowReports={() => undefined} />,
		);
		expect(investigatingHtml).toContain("Collecting evidence before reporting to providers.");
		expect(investigatingHtml).not.toContain("Reported to 0 providers.");

		const resolvingHtml = renderToStaticMarkup(
			<SubmissionTakedownCard reports={[report("resolving")]} reportCount={1} joinedCases={[]} onShowReports={() => undefined} />,
		);
		expect(resolvingHtml).toContain("Resolving responsible providers.");
	});
});
