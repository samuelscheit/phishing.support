import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reviewedExamples } from "./reviewed_examples";

const run = (...args: string[]) => Bun.spawnSync({
	cmd: [process.execPath, "--no-env-file", join(import.meta.dir, "../../../../scripts/evaluate_decisions.ts"), ...args],
	env: { NODE_ENV: "test", PATH: process.env.PATH },
});

test("the release check succeeds on the reviewed set, fails a regression and distinguishes invalid inputs", () => {
	const directory = mkdtempSync(join(tmpdir(), "decision-evaluation-"));
	try {
		const baseline = run("--split", "evaluation", "--sample", "1", "--seed", "fixed");
		expect(baseline.exitCode).toBe(0);
		expect(JSON.parse(baseline.stdout.toString()).baseline.totals).toMatchObject({ cases: 4, incorrectCases: 0 });
		const dataset = join(directory, "cases.json");
		const observed = join(directory, "candidate.json");
		const item = reviewedExamples.find(({ id }) => id === "sign-in-with-transfer")!;
		writeFileSync(dataset, JSON.stringify([item]));
		writeFileSync(observed, JSON.stringify([{ id: item.id, answers: [{ ...item.pages[0]!.answer, finding: "benign" }] }]));
		const candidate = run("--cases", dataset, "--candidate", observed);
		expect(candidate.exitCode).toBe(1);
		const result = JSON.parse(candidate.stdout.toString());
		expect(result.baseline.totals.missedTargets).toBe(0);
		expect(result.candidate.totals.missedTargets).toBe(1);
		expect(result.candidate.cases[0].missed).toEqual(["https://mirror.example.net/session"]);
		expect(run("--sample", "-1").exitCode).toBe(2);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 20_000);
