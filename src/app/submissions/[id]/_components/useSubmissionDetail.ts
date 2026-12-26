"use client";

import { useEffect, useRef, useState } from "react";
import type { SubmissionDetail } from "@/lib/submissions/details";
import { postJson } from "@/lib/http/client";
import type { ReporterInstructionsDraft } from "@/components/ReporterInstructionsFields";

const ACTIVE_SUBMISSION_POLL_MS = 3_000;
const ACTIVE_REPORTING_POLL_MS = 5_000;
const REVIEW_POLL_MS = 60_000;
const ERROR_BACKOFF_MS = 10_000;
/** Minimum age before a settled case refreshes on tab focus, so alt-tabbing does not spam the API. */
const SETTLED_VISIBILITY_REFRESH_MS = 60_000;

const ACTIVE_SUBMISSION_STATUSES = new Set(["queued", "running"]);
const ACTIVE_INVESTIGATION_STATUSES = new Set(["queued", "running"]);
const ACTIVE_REPORT_STATUSES = new Set(["investigating", "accepted", "resolving", "verifying", "queued", "running"]);
const ACTIVE_ROUTE_STATUSES = new Set(["resolving", "verified", "queued", "running", "escalating_to_portal"]);

/**
 * How often the page should poll `/api/submissions/[id]`, or `null` once the case is settled
 * (no active visit, analysis, investigation, or in-flight report dispatch).
 */
export function submissionPollIntervalMs(submission: SubmissionDetail | null): number | null {
	if (!submission) return null;
	if (ACTIVE_SUBMISSION_STATUSES.has(submission.status.toLowerCase())) return ACTIVE_SUBMISSION_POLL_MS;
	if (submission.data.kind === "email" && submission.data.email?.retryingLinks) return ACTIVE_SUBMISSION_POLL_MS;
	if (submission.analysisRuns.some((run) => run.status === "running")) return ACTIVE_SUBMISSION_POLL_MS;
	if (submission.data.kind === "website" && submission.data.website.investigation && ACTIVE_INVESTIGATION_STATUSES.has(submission.data.website.investigation.status)) {
		return ACTIVE_SUBMISSION_POLL_MS;
	}
	const reportingInFlight = submission.reports.some(
		(report) =>
			ACTIVE_REPORT_STATUSES.has(report.status) ||
			report.routes.some((route) => ACTIVE_ROUTE_STATUSES.has(route.status) || route.nextWork.some((work) => work.running)),
	);
	if (reportingInFlight) return ACTIVE_REPORTING_POLL_MS;
	if (submission.status === "review") return REVIEW_POLL_MS;
	return null;
}

/**
 * The submission, polled only while work is active and the tab is visible, with the retry action.
 * Settled cases stop timer polling and only refresh on tab focus after `SETTLED_VISIBILITY_REFRESH_MS`.
 */
export function useSubmissionDetail(id: string, initial: SubmissionDetail | null | undefined) {
	const [submission, setSubmission] = useState<SubmissionDetail | null>(initial ?? null);
	const [loading, setLoading] = useState(!initial);
	const [retrying, setRetrying] = useState(false);
	const [retryError, setRetryError] = useState<string | null>(null);
	const etagRef = useRef<string | null>(null);
	const loadedForIdRef = useRef<string | null>(initial ? id : null);
	const lastLoadedAtRef = useRef<number>(initial ? Date.now() : 0);

	const pollMs = submissionPollIntervalMs(submission);

	useEffect(() => {
		let cancelled = false;
		let inFlight = false;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		if (loadedForIdRef.current !== id) {
			etagRef.current = null;
			lastLoadedAtRef.current = 0;
		}

		const clearTimer = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};

		const schedule = (delayMs: number) => {
			clearTimer();
			if (cancelled || stopped || document.visibilityState !== "visible") return;
			timer = setTimeout(() => {
				timer = undefined;
				void fetchDetail(true);
			}, delayMs);
		};

		const fetchDetail = async (continuePolling: boolean) => {
			if (cancelled || inFlight) return;
			inFlight = true;
			let nextDelay = pollMs;
			try {
				const headers = etagRef.current ? { "If-None-Match": etagRef.current } : undefined;
				const res = await fetch(`/api/submissions/${id}`, headers ? { headers } : undefined);
				if (cancelled) return;
				loadedForIdRef.current = id;
				lastLoadedAtRef.current = Date.now();
				if (res.status === 304) return;
				if (res.status === 404) {
					stopped = true;
					return;
				}
				if (res.ok) {
					const nextEtag = res.headers.get("etag");
					if (nextEtag) etagRef.current = nextEtag;
					const nextSubmission = (await res.json()) as SubmissionDetail;
					if (cancelled) return;
					setSubmission(nextSubmission);
					nextDelay = submissionPollIntervalMs(nextSubmission);
				} else if (nextDelay !== null) {
					nextDelay = Math.max(nextDelay, ERROR_BACKOFF_MS);
				}
			} catch (err) {
				console.error("Failed to fetch submission:", err);
				if (nextDelay !== null) nextDelay = Math.max(nextDelay, ERROR_BACKOFF_MS);
			} finally {
				inFlight = false;
				if (!cancelled) {
					setLoading(false);
					if (continuePolling && nextDelay !== null) schedule(nextDelay);
				}
			}
		};

		const onVisibilityChange = () => {
			if (document.visibilityState !== "visible") {
				clearTimer();
				return;
			}
			if (pollMs !== null) {
				void fetchDetail(true);
			} else if (Date.now() - lastLoadedAtRef.current >= SETTLED_VISIBILITY_REFRESH_MS) {
				void fetchDetail(false);
			}
		};

		const needsInitialFetch = loadedForIdRef.current !== id;
		if (needsInitialFetch) {
			void fetchDetail(true);
		} else if (pollMs !== null && document.visibilityState === "visible") {
			schedule(pollMs);
		}

		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			cancelled = true;
			clearTimer();
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [id, pollMs]);

	/** Analyze the case again; with `instructions` the reporter's stored ones are replaced, without them kept. */
	const retryAnalysis = async (instructions?: ReporterInstructionsDraft) => {
		setRetrying(true);
		setRetryError(null);
		try {
			const queued = await postJson(`/api/submissions/${id}/retry`, instructions ? { instructions } : undefined, "Retry failed");
			if (!queued.ok) throw new Error(queued.error);
			etagRef.current = null;
			const refreshed = await fetch(`/api/submissions/${id}`);
			if (refreshed.ok) {
				const nextEtag = refreshed.headers.get("etag");
				if (nextEtag) etagRef.current = nextEtag;
				lastLoadedAtRef.current = Date.now();
				setSubmission(await refreshed.json());
			}
		} catch (error) {
			setRetryError(error instanceof Error ? error.message : "Unable to queue retry.");
		} finally {
			setRetrying(false);
		}
	};

	return { submission, loading, retrying, retryError, retryAnalysis };
}
