import { z } from "zod";

import { sha256Hex } from "../../../util/hash";
import type { RouteData } from "./draft";

/**
 * The reported phishing message as a stored draft pins it: by artifact and
 * hash, its bytes stay in the evidence artifact (the recipient-redacted RFC
 * 822 source `buildEmailPhishingRequest` stores).
 */
export const reportedMessageShape = z.object({ artifactId: z.string(), sha256: z.string(), bytes: z.number() });

export type ReportedMessage = z.infer<typeof reportedMessageShape>;

type EvidenceArtifact = RouteData["evidenceArtifacts"][number];

/**
 * The report's phishing message among its evidence: the one a stored draft
 * pins (a different one that arrived later is not swapped in), else the
 * report's RFC 822 source; only while its bytes still match their hash.
 */
export function reportedMessageArtifact(evidence: readonly EvidenceArtifact[], stored?: Pick<ReportedMessage, "artifactId">): EvidenceArtifact | undefined {
	const artifact = evidence.find((candidate) => stored ? candidate.id.toString() === stored.artifactId : candidate.mimeType === "message/rfc822");
	return artifact && sha256Hex(artifact.blob) === artifact.sha256 ? artifact : undefined;
}

/** The message a verified draft pins; `verify` proved it is there and intact. */
export function pinnedReportedMessage(evidence: readonly EvidenceArtifact[], stored: ReportedMessage): EvidenceArtifact {
	const artifact = reportedMessageArtifact(evidence, stored);
	if (!artifact) throw new Error("The reported message the draft pins is no longer in the report's evidence.");
	return artifact;
}
