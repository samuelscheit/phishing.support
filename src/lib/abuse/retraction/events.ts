/** A report was withdrawn with its case, retracted as a false positive (`data.reason`). */
export const REPORT_RETRACTED_EVENT = "report.retracted";
/**
 * A case no longer stands on another case's report (`data.submissionId`,
 * `data.reason`): the report's site was found legitimate while the case
 * stands on other findings, retracted for those sites only.
 */
export const CASE_LEFT_REPORT_EVENT = "report.case_left";
/**
 * A route's provider was told the report it received was a false positive
 * (`data.to`), or (`data.coveredBy`: route and message) by the message about
 * the provider's submission sent through another route of it: a form that
 * takes one message per submission (Netcraft's issue report).
 */
export const RETRACTION_SENT_EVENT = "route.retraction_sent";
/** Telling a route's provider failed (`data.error`); the next retraction run tries again. */
export const RETRACTION_FAILED_EVENT = "route.retraction_failed";
/**
 * A route's provider has no channel that takes a message about a filed
 * report (a form-only provider): the operator withdraws it by hand, with the
 * prepared text (`data.text`). Listed with the escalation steps only a person
 * can take, and settled the same way.
 */
export const RETRACTION_MANUAL_EVENT = "route.retraction_manual";

/** The correlation key of a route's retraction message: one per route, ever. */
export const retractionKey = (routeId: bigint) => `${RETRACTION_KEY_PREFIX}${routeId.toString()}`;
export const RETRACTION_KEY_PREFIX = "retraction:";
