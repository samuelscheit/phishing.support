# Evaluate website reporting decisions offline

Run the reviewed examples from the repository root.

```sh
bun --no-env-file scripts/evaluate_decisions.ts
```

The command reads fixed captures, recorded classifier answers and ownership findings. It applies the production evidence checks, associates each verdict with its captured URL, checks whether an ordinary link led to a proven collection step, and decides which sign-ins need ownership review. It never opens a browser, queries a model, connects to a database or sends a report.

The ten [synthetic examples](../../src/lib/website/evaluation/reviewed_examples.ts) are regression controls. They recreate decision patterns found in the website tests. Their error counts do not estimate the accuracy of a deployed model.

## What goes to review

When an ownership lookup fails, an ordinary sign-in page needs separate evidence of harm before it can be reported automatically. The system keeps the original capture and checks ownership again after two minutes. If the lookup is still unavailable, a final check follows ten minutes later. Confirmed ownership clears the finding. An inconclusive result or two unavailable retries send the page to the operator inbox. The operator can review the captured page and quoted evidence, record a reason, then approve or dismiss the finding. The queue opens no provider work for that sign-in while it is held.

If a report went out in error, record the affected sites and whether the brand's ownership was verified. Use `--not-legitimate` with [the withdrawal command](../../scripts/retract_false_positive.ts) when there is insufficient evidence to endorse ownership. A withdrawn report alone does not establish that the site was legitimate. Keep that distinction when choosing evaluation labels.

The inbox lets an operator retry one recipient with the saved decision. An unconfirmed send stays unresolved until the outcome is known. A successful correction asks the provider to disregard the original report. It cannot confirm that any suspension was reversed.

Running a site-only withdrawal again without `--site` retains its original scope. If there are several earlier scopes, name the affected sites or use the recipient-specific retry in the inbox. To deliberately withdraw all remaining reports on that case, pass `--whole-case` or send `wholeCase: true` to the operator endpoint. A new withdrawal preserves the ownership decisions already recorded for earlier sites.

## Compare a change

Keep related sites in one campaign. Use the development campaigns while adjusting a rule or prompt. Use the disjoint evaluation campaigns to check the final candidate. The runner rejects a campaign in both splits, even if the command selects only one.

```sh
bun --no-env-file scripts/evaluate_decisions.ts --split development
bun --no-env-file scripts/evaluate_decisions.ts --cases reviewed.json --candidate answers.json --split evaluation --sample 100 --seed release-1
```

The second command compares the original and candidate answers against the same reviewed targets. Omit `--sample` to include every reviewed case. Otherwise it selects up to that many unreported cases by a seeded hash of each case ID and keeps all confirmed and withdrawn controls. Record the seed with the result. Reordering the file leaves the sample unchanged.

The JSON output lists each case's expected and actual decisions. A report against the wrong page counts both as an erroneous target and a miss when the intended page was skipped. Review workload counts distinct targets held for an operator. The median time to first report uses only supplied observations with a report decision. A null median means there were no such observations.

| Exit code | Meaning |
| --- | --- |
| 0 | All selected decisions and targets match the review. |
| 1 | At least one selected decision or target differs. Check the per-case differences. |
| 2 | Arguments, reviewed data or candidate outputs are invalid or incomplete. |

When a candidate is supplied, its results determine the exit code. The baseline remains visible for comparison.

## Prepare reviewed data

An operator should label the exact URLs to report, the exact URLs that warrant human review and the reason for the decision before inspecting candidate outputs. Include confirmed cases, cases withdrawn after a false report and a sample of unreported submissions. The last group lets reviewers find missed threats.

`--cases` accepts a JSON array shaped like [ReviewedCase](../../src/lib/website/evaluation/replay.ts). Each entry has a unique `id`, a `campaign`, a `split` of `development` or `evaluation`, a `source` of `confirmed`, `withdrawn` or `unreported`, a `rationale`, `pages` and `expected`. Include one judged page per site in visit order. Each page carries its `url`, captured `text`, `html` and structured `answer`. Add `hasScreenshot`, `dataSent`, `officialUrl` and the observed `ownership` result when applicable. Use `verified`, `unavailable` or `inconclusive` for ownership. A new proposed brand address cannot inherit a different brand's ownership evidence.

`expected.report` and `expected.review` are disjoint arrays of exact captured URLs. Leave both empty for a case that warrants no action.

`--candidate` accepts a JSON array. For each selected case provide its `id` and one structured classifier answer per page, in the same order. For example, an alternative model might judge the synthetic single-page case below benign.

```json
[
  {
    "id": "sign-in-with-transfer",
    "answers": [
      {
        "finding": "benign",
        "phishingBasis": "none",
        "evidenceQuote": "",
        "collectionFieldRefs": [],
        "lureKind": "none",
        "hiddenFrameRef": "",
        "mobileHandoff": false,
        "impersonatedBrand": "",
        "brandOfficialUrl": "",
        "brandEvidenceSource": "none",
        "brandEvidenceQuote": ""
      }
    ]
  }
]
```

This answer misses the independently observed transfer, so a dataset containing just this case exits with code 1. Include the remaining selected case IDs for a full run. Each reviewed or candidate entry can include `firstReportMs`, the measured time in milliseconds from submission to its first provider report. The runner never substitutes replay speed for that measurement.

The current replay covers the website decision on captured page text and recorded form behavior. It does not evaluate browser navigation, live brand research, screenshot interpretation, file analysis, email classification, delivery or provider response.
