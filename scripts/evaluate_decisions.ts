/**
 * Replay reviewed website captures. No database, credentials, browser or
 * delivery channel is used. Only stored classifier answers are accepted.
 *
 * bun --no-env-file scripts/evaluate_decisions.ts [--split evaluation] [--sample 10] [--seed trial-1]
 * bun --no-env-file scripts/evaluate_decisions.ts --cases reviewed.json --candidate answers.json
 *
 * --cases takes a JSON array shaped like reviewedExamples. Include one
 * judged page per site, in visit order. --candidate takes a JSON array of
 * {id, answers: [classifier output per page], firstReportMs?: number}.
 * Provide the observed time from submission to first report in milliseconds
 * only if available. Missing times are excluded from the median.
 *
 * Exit 0 on an exact match, 1 for a decision or target mismatch in the
 * selected run, 2 for invalid data or arguments.
 */
import { parseArgs } from "node:util";

import { reviewedExamples } from "../src/lib/website/evaluation/reviewed_examples";
import { type EvaluationOptions, replayDecisions } from "../src/lib/website/evaluation/replay";

try {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			cases: { type: "string" }, candidate: { type: "string" }, split: { type: "string" },
			sample: { type: "string" }, seed: { type: "string" },
		},
	});
	const { split, sample, seed } = values;
	if (split !== undefined && split !== "development" && split !== "evaluation") throw new Error("Select development or evaluation.");
	if (sample !== undefined && !/^\d+$/.test(sample)) throw new Error("Use a nonnegative integer for --sample.");
	const dataset = values.cases === undefined ? reviewedExamples : await Bun.file(values.cases).json();
	const options: EvaluationOptions = { split, seed, unreportedSample: sample === undefined ? undefined : Number(sample) };
	const baseline = await replayDecisions(dataset, options);
	const candidate = values.candidate === undefined ? undefined
		: await replayDecisions(dataset, { ...options, candidate: await Bun.file(values.candidate).json() });
	console.log(JSON.stringify({ dataset: values.cases ?? "synthetic examples", baseline, candidate }, null, 2));
	process.exitCode = (candidate ?? baseline).totals.incorrectCases ? 1 : 0;
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 2;
}
