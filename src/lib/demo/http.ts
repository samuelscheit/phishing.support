import { NextRequest } from "next/server";

import { POST as review } from "@/app/api/operator/drafted-mails/[routeId]/route";
import { GET as artifact } from "@/app/api/reports/[reportId]/artifacts/[artifactId]/route";
import { GET as submissions } from "@/app/api/submissions/route";
import { GET as submission } from "@/app/api/submissions/[id]/route";

import { listDraftedMails } from "../abuse/approval/drafted_mail";
import { isId } from "../db/ids";
import { createOperatorSessionToken, OPERATOR_SESSION_COOKIE } from "../http/operator_auth";
import { getSubmissionDetails } from "../submissions/details";
import { getWebsiteReceipt } from "../submissions/website";
import { demoAssets } from "./assets";
import { replayDemoEmail, type seedDemo } from "./fixtures";
import { renderDemo } from "./page";

type Session = Awaited<ReturnType<typeof seedDemo>>;

async function demoPage({ emailId, websiteId, routeId }: Session, url: URL, caseId?: string) {
	const ids = url.searchParams.getAll("receipt");
	const receipt = caseId && ids.length === 1 ? await getWebsiteReceipt(caseId, ids[0]!) : undefined;
	if (ids.length && !receipt) return new Response("No such sample receipt.", { status: 404 });
	const [email, website, drafts] = await Promise.all([
		getSubmissionDetails(emailId),
		getSubmissionDetails(websiteId),
		url.pathname === "/operator/approvals" ? listDraftedMails() : [],
	]);
	return renderDemo({
		path: url.pathname,
		lang: url.searchParams.get("lang") === "de" ? "de" : "en",
		receipt,
		submission: caseId === websiteId ? website : caseId === emailId ? email : undefined,
		state: {
			emailId, websiteId,
			recovered: email?.status === "reported",
			suspended: website?.reports[0]?.latestCheck?.state === "host_suspended",
			draft: drafts.find((mail) => mail.routeId === routeId) ?? null,
			decision: website?.reports[0]?.routes.find((route) => String(route.id) === routeId)?.status,
		},
	});
}

export async function handleDemo(request: Request, origin: string, session: Session): Promise<Response> {
	const url = new URL(request.url);
	const { pathname, host, origin: target } = url;
	const source = request.headers.get("origin");
	if (target !== origin || request.headers.get("host") !== host || ((source !== null || request.method !== "GET") && source !== origin)) {
		return Response.json({ error: "Use the printed loopback address." }, { status: 403 });
	}
	if (request.method === "GET") {
		if (pathname === "/demo.js" || pathname === "/demo.css") {
			return new Response((await demoAssets())[pathname], { headers: { "cache-control": "no-store" } });
		}
		const id = [session.emailId, session.websiteId].find((item) => pathname === `/submissions/${item}`);
		if (id || pathname === "/" || pathname === "/operator/approvals") return demoPage(session, url, id);
		if (pathname === "/api/submissions") return submissions(new NextRequest(request.url));
		for (const id of [session.emailId, session.websiteId]) {
			if (pathname === `/api/submissions/${id}`) return submission(request, { params: Promise.resolve({ id }) });
		}
		const file = /^\/api\/reports\/(\d+)\/artifacts\/(\d+)$/.exec(pathname);
		if (file && isId(file[1]!) && isId(file[2]!)) {
			return artifact(request, { params: Promise.resolve({ reportId: file[1]!, artifactId: file[2]! }) });
		}
	}
	if (request.method === "POST") {
		if (pathname === "/demo/replay" || pathname === "/demo/suspension") {
			if (url.search || (await request.text()).length) {
				return Response.json({ error: "Only the built-in sample can be replayed." }, { status: 400 });
			}
			if (pathname === "/demo/replay") return Response.json({ emailId: await replayDemoEmail() });
			await session.replaySuspension();
			return Response.json({ websiteId: session.websiteId });
		}
		if (pathname === `/api/operator/drafted-mails/${session.routeId}`) {
			const body = await request.json().catch(() => null) as { action?: string } | null;
			if (!body?.action || !["save", "approve", "discard"].includes(body.action)) {
				return Response.json({ error: "Choose a draft action." }, { status: 400 });
			}
			// Only the disposable operator session reaches this handler. Never read or set browser login cookies.
			const internal = new Request(request.url, {
				method: "POST",
				headers: { cookie: `${OPERATOR_SESSION_COOKIE}=${createOperatorSessionToken()}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			return review(internal, { params: Promise.resolve({ routeId: session.routeId }) });
		}
	}
	return Response.json({ error: "This action is unavailable in the local demo." }, { status: 404 });
}
