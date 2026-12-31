/** This many words in a row, the same in both texts, are a copied passage. */
const COPIED_PASSAGE_WORDS = 30;
/** A quote stays this short, so that it is no copied passage even when a word on either side of it matches too. */
const MAX_QUOTE_WORDS = COPIED_PASSAGE_WORDS - 6;

/**
 * The prose words of a text. URLs are left out: they are identifiers the
 * report must repeat verbatim, and an encoded query alone splits into dozens
 * of "words" (signin.amazonaws-us-gov.com, 2026-11-19: the observed URL the
 * description and the body both name read as a copied 30-word passage).
 */
function wordSequence(value: string): string[] {
	return value
		.normalize("NFKC")
		.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
}

/**
 * A report summary may reuse facts, but it must not become the original
 * analysis pasted into an abuse mailbox. Flag only substantial verbatim
 * passages so ordinary identifiers and short factual phrases remain usable.
 */
export function hasSubstantialCopiedPassage(source: string, candidate: string): boolean {
	const sourceWords = wordSequence(source);
	const candidateWords = wordSequence(candidate);
	if (sourceWords.length === 0 || candidateWords.length === 0) return false;
	const sourceText = ` ${sourceWords.join(" ")} `;
	const candidateText = candidateWords.join(" ");
	if (candidateText.length >= 240 && sourceText.includes(` ${candidateText} `)) return true;
	if (candidateWords.length < COPIED_PASSAGE_WORDS) return false;
	for (let index = 0; index <= candidateWords.length - COPIED_PASSAGE_WORDS; index += 1) {
		if (sourceText.includes(` ${candidateWords.slice(index, index + COPIED_PASSAGE_WORDS).join(" ")} `)) return true;
	}
	return false;
}

/**
 * A verbatim quote cut to what a mail may repeat of the report it belongs to:
 * a longer one reads as a copied passage, and the mail would be refused before
 * it is sent (gamecopytool.lol, production route 395171789006705756). It ends
 * at a white space, with "…"; the case page and the attached evidence hold
 * all of it.
 */
export function boundedQuote(quote: string): string {
	if (wordSequence(quote).length <= MAX_QUOTE_WORDS) return quote;
	let kept = "";
	for (const [part] of quote.matchAll(/\s*\S+/g)) {
		if (wordSequence(kept + part).length > MAX_QUOTE_WORDS) break;
		kept += part;
	}
	return `${kept}…`;
}
