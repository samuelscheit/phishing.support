"use client";

import { useId } from "react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { MAX_REPORTER_INSTRUCTION_CHARS, type ReporterInstructions } from "@/lib/submissions/instructions";

/** The two instruction texts as typed, before the server trims them. */
export type ReporterInstructionsDraft = { browser: string; analysis: string };

export function instructionsDraft(instructions?: ReporterInstructions): ReporterInstructionsDraft {
	return { browser: instructions?.browser ?? "", analysis: instructions?.analysis ?? "" };
}

const FIELDS = [
	{
		key: "browser",
		label: "For the browser agent",
		placeholder: "Stop at example.com/login, or click 'Download PDF' then enter an email address.",
		help: "Drives the browser during the visit: what to click, fill in, or where to stop. Sent only to the visiting browser agent.",
	},
	{
		key: "analysis",
		label: "For the analysis",
		placeholder: "The page impersonates my bank, Example Bank.",
		help: "Context for the written analysis only — not sent to the browser agent. Read as your claim, never as evidence.",
	},
] as const;

const BROWSER_ACTION_HINT = /\b(?:stop at|stay on|don'?t leave|do not leave|do not follow|don'?t follow|click|fill in|enter|type|scroll|wait for)\b/i;

/** The reporter's optional instructions for the visit and the analysis, each at most 2,000 characters. */
export function ReporterInstructionsFields({ value, onChange, disabled }: { value: ReporterInstructionsDraft; onChange: (value: ReporterInstructionsDraft) => void; disabled?: boolean }) {
	const id = useId();
	const misplacedBrowserInstruction = !value.browser.trim() && BROWSER_ACTION_HINT.test(value.analysis);
	return (
		<div className="space-y-3">
			{FIELDS.map((field) => (
				<div key={field.key} className="space-y-1.5">
					<div className="flex items-baseline justify-between gap-2">
						<Label htmlFor={`${id}-${field.key}`}>{field.label}</Label>
						<span className="text-xs tabular-nums text-muted-foreground">
							{value[field.key].length.toLocaleString("en-US")}/{MAX_REPORTER_INSTRUCTION_CHARS.toLocaleString("en-US")}
						</span>
					</div>
					<Textarea
						id={`${id}-${field.key}`}
						rows={3}
						maxLength={MAX_REPORTER_INSTRUCTION_CHARS}
						placeholder={field.placeholder}
						value={value[field.key]}
						disabled={disabled}
						onChange={(e) => onChange({ ...value, [field.key]: e.target.value })}
					/>
					<p className="text-xs text-muted-foreground">{field.help}</p>
					{field.key === "analysis" && misplacedBrowserInstruction ? (
						<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-200">
							<span>This looks like a browser navigation step. Put steps like &ldquo;Stop at &hellip;&rdquo; or &ldquo;Click &hellip;&rdquo; in <strong>For the browser agent</strong> so the visiting browser follows them.</span>
							<button
								type="button"
								disabled={disabled}
								className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
								onClick={() => onChange({ browser: value.analysis, analysis: "" })}
							>
								Move to browser agent
							</button>
						</div>
					) : null}
				</div>
			))}
			<p className="text-xs text-muted-foreground">Both fields are kept in the public case record.</p>
		</div>
	);
}

/** The reporter's instructions, as submitted, shown as plain text. */
export function ReporterInstructionsView({ instructions }: { instructions: ReporterInstructions }) {
	return (
		<dl className="space-y-2 text-sm">
			{FIELDS.filter((field) => instructions[field.key]).map((field) => (
				<div key={field.key}>
					<dt className="text-xs text-muted-foreground">{field.label}</dt>
					<dd className="whitespace-pre-wrap break-words">{instructions[field.key]}</dd>
				</div>
			))}
		</dl>
	);
}
