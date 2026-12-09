/**
 * Recognize script files that are not a kit's own code: what a build tool
 * emits the same way for every app built with it (the framework, runtime,
 * polyfill and vendor chunks of Next.js, Turbopack, webpack, Gatsby, Angular,
 * Create React App, Vue CLI and Vite). Two unrelated sites built with the same versions serve them byte
 * for byte (Next.js's `framework-*.js` is React and ReactDOM and nothing
 * else), so sharing one says nothing about who runs a site. The kit's own
 * code lives in the other chunks of its build, which still link.
 *
 * - `thirdPartyBundle` reads the content of a webpack or Turbopack file while
 *   the capture has its bytes: a chunk whose every module is a recognized
 *   library (re-exports aside), or a bundler runtime alone, is third-party.
 *   So is a bundle whose own code (every module of no recognized library,
 *   and the code outside them) has no page access at all (`PAGE_ACCESS`: no
 *   rendering, DOM, address, event, form, storage or network access, and no
 *   code built at run time or obfuscated). Such code computes (dates,
 *   hashes, collections: lodash, moment, a crypto library) but cannot be the
 *   part of a kit that phishes, and an npm package no signature names is the
 *   same bytes on every site that uses it (production incident 2026-11-30: a
 *   lodash chunk on 32 unrelated domains linked them). Any other bundle file
 *   is the app's own code, whatever it is called (unless a build tool's chunk
 *   name says otherwise). A file of no bundler (a flat Rollup or hand-written
 *   script) cannot be judged by its content.
 * - `thirdPartyScript` combines that verdict with the file's name: the name a
 *   build tool gives its framework, runtime and vendor chunks is final (no
 *   build puts the app's code there; Next.js's `main-*.js` is its client
 *   router, whose modules no library signature names), else the content
 *   verdict. Linking, the kit sibling search and liveness all use it: none
 *   links sites by such a file, searches it, or takes it for proof that a
 *   site still serves its kit (code without page access is not what
 *   phishes, so its being served proves nothing about the phishing).
 * - `libraryFileName` names a public library by its distribution file name.
 *   Kits dress their own code in such names (the exploit kit of production
 *   case 377486973465530391 served its lure as `/src/recaptcha.js`), so a
 *   name never stops sites from linking; only liveness, which must not take
 *   a library any page may load for proof the kit is still served, uses it.
 */

/** Code outside a bundle's modules (its push call, a runtime's bootstrap) below this size is glue: less than a kit file must be. */
const MAX_GLUE_BYTES = 1_024;
/** A module of no recognized library is the app's own code unless it is at most this large: a re-export (`e.exports=n(7294)`). */
const MAX_REEXPORT_BYTES = 128;
/** A bundler's runtime is a few KiB (webpack 2–6, Turbopack 10–12); a larger file that looks like one carries an app. */
const MAX_RUNTIME_BYTES = 14 * 1024;

/** A content hash in an emitted file name: hex (webpack, Next.js) or a base64url/base36 run with a digit (Turbopack, Vite, esbuild); never a word. */
const HASH = String.raw`(?:[0-9a-f]{8,}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,})`;

/**
 * File names a build tool gives files that only ever hold its framework,
 * runtime, polyfills or vendor libraries, as path suffixes (any base path or
 * asset prefix before them). A page's own chunk (`pages/_app`, `_error`,
 * `_not-found`) is not among them: the framework's default is smaller than a
 * kit file can be, so a larger one is the app's code.
 */
const BUILD_FILES: ReadonlyArray<{ path: RegExp; label: string }> = [
	{ path: new RegExp(String.raw`/_next/static/chunks/(framework|main-app|main|webpack|polyfills|turbopack|react-refresh|amp)-${HASH}\.js$`), label: "Next.js $1 chunk" },
	{ path: /^\/(framework|webpack-runtime|polyfill)-[0-9a-f]{20}\.js$/, label: "Gatsby $1 chunk" },
	{ path: /\/(runtime|polyfills)\.[0-9a-f]{16}\.js$/, label: "Angular $1 chunk" },
	{ path: /\/(polyfills)-[A-Z0-9]{8}\.js$/, label: "Angular $1 chunk" },
	{ path: /\/static\/js\/(runtime-main)\.[0-9a-f]{8}\.js$/, label: "Create React App $1 chunk" },
	{ path: /\/js\/(chunk-vendors)\.[0-9a-f]{8}\.js$/, label: "Vue CLI $1 chunk" },
	{ path: new RegExp(String.raw`/assets/(?:chunks/)?(framework|vendors?|modulepreload-polyfill|polyfills(?:-legacy)?)[.-]${HASH}\.js$`), label: "Vite $1 chunk" },
	{ path: /\/(vendors~[\w~.-]+?)\.[0-9a-f]{8,}(?:\.chunk)?\.js$/, label: "webpack $1 chunk" },
	// WordPress core, theme, and plugin scripts are shared across unrelated legitimate sites
	// (production case 388782807029125213 / moyotziv.net: JNews theme scripts spawned 55 false-positive sibling visits).
	{ path: /\/(wp-includes)\/.+\.js$/i, label: "WordPress core script" },
	{ path: /\/(wp-content\/themes)\/.+\.js$/i, label: "WordPress theme script" },
	{ path: /\/(wp-content\/plugins)\/.+\.js$/i, label: "WordPress plugin script" },
];

/** Public libraries a site may host itself, by their distribution file names. */
const LIBRARY_NAMES = String.raw`jquery|bootstrap|popper|lodash|underscore|react|react-dom|vue|angular|moment|axios|modernizr|polyfills?|core-js|swiper|slick|owl\.carousel|select2|gsap|font-?awesome|lazysizes|recaptcha|hcaptcha|turnstile|cookieconsent|wp-emoji|wp-embed`;
/** `jquery.min.js`, `jquery-3.7.1.min.js`, `react-dom.production.min.js`, `bootstrap.bundle.js`; never `react-login.js`. */
const LIBRARY_FILE = new RegExp(String.raw`/(${LIBRARY_NAMES})(?:[.-](?:min|slim|bundle|full|umd|esm|global|prod|production|dev|development|release|v?\d[\w.]*))*\.js$`, "i");
/** A library's or a CMS core's directory: `/vendor/jquery/…`, `/wp-includes/…`, `/wp-content/themes/…`, `/node_modules/…`. */
const LIBRARY_DIRECTORY = new RegExp(String.raw`/(${LIBRARY_NAMES}|wp-includes|wp-content/plugins|wp-content/themes|node_modules|cdn-cgi)/`, "i");

function pathnameOf(url: string): string | undefined {
	try {
		return new URL(url).pathname;
	} catch {
		return undefined;
	}
}

/**
 * The third-party code a captured script is, e.g. "Next.js framework chunk"
 * or "react, react-dom, scheduler", from its URL and the verdict its capture
 * recorded on its content (`thirdPartyBundle`; undefined when none was);
 * undefined for the kit's own code.
 */
export function thirdPartyScript(url: string, content?: string | null): string | undefined {
	const pathname = pathnameOf(url) ?? "";
	for (const { path, label } of BUILD_FILES) {
		const match = path.exec(pathname);
		if (match) return label.replace("$1", match[1]!);
	}
	return content ?? undefined;
}

/** The public library a script URL names by its distribution file name or directory, e.g. "jquery"; undefined for any other. */
export function libraryFileName(url: string): string | undefined {
	const pathname = pathnameOf(url) ?? "";
	return (LIBRARY_FILE.exec(pathname) ?? LIBRARY_DIRECTORY.exec(pathname))?.[1]!.toLowerCase();
}

/**
 * What only a library's own module holds; a kit's module using the library
 * calls it and never holds these. All are CommonJS or UMD files (as webpack
 * resolves the package for a browser), which webpack and Turbopack keep as
 * modules of their own (never concatenated with an app's module). Packages
 * whose browser entry is an ES module (chart.js 4, d3 7, katex, xlsx) get
 * none: webpack may concatenate them into the module importing them, where
 * a signature would make the kit's code a library's. Those that touch no
 * page are third-party code anyway (`PAGE_ACCESS`). Matched with comments
 * left out, so a comment naming one proves nothing. Helpers Babel inlines
 * into the app's own modules (regenerator, object spread) are deliberately
 * not among them. Each is checked against the package's published build.
 */
const LIBRARY_SIGNATURES: ReadonlyArray<{ library: string; test: RegExp }> = [
	{ library: "react-dom", test: /"__react(?:Fiber|Container)\$"|__REACT_DEVTOOLS_GLOBAL_HOOK__\.checkDCE/ },
	{ library: "react", test: /["']react\.(?:transitional\.)?element["']/ },
	{ library: "scheduler", test: /\.unstable_scheduleCallback\s*=/ },
	{ library: "prop-types", test: /SECRET_DO_NOT_PASS_THIS_OR_YOU_WILL_BE_FIRED/ },
	{ library: "object-assign", test: /Object\.assign cannot be called with null or undefined/ },
	// Not `__core-js_shared__`: lodash reads core-js's store by that name.
	{ library: "core-js", test: /Denis Pushkarev/ },
	{ library: "lodash", test: /__lodash_hash_undefined__|__lodash_placeholder__/ },
	// Its locale modules call `defineLocale`, as an app may; they have no page access.
	{ library: "moment", test: /moment construction falls back to js Date\(\)/ },
	{ library: "crypto-js", test: /Native crypto module could not be used to get secure random number/ },
	{ library: "bn.js", test: /Number can only safely store up to 53 bits/ },
	{ library: "elliptic", test: /The recovery param is more than two bits|ffffffff ffffffff ffffffff fffffffe ffffffff ffffffff/ },
	{ library: "buffer", test: /Attempt to allocate Buffer larger than maximum|The "buf1", "buf2" arguments must be one of type Buffer or Uint8Array/ },
	{ library: "highlight.js", test: /One of your code blocks includes unescaped HTML|Falling back to no-highlight mode for this block/ },
	// A language module (`highlight.js/lib/languages/*`) is a grammar whose keywords name browser APIs (`document`, `fetch`): matched by the keys of its modes.
	{ library: "highlight.js", test: /^(?=[\s\S]*\b(?:illegal:|aliases:\s*\[))(?=[\s\S]*\brelevance:\s*\d)(?=[\s\S]*\bcontains:\s*\[)(?=[\s\S]*\bbegin:\s*\/)/ },
	{ library: "jszip", test: /This method has been removed in JSZip 3\.0/ },
];

/** Ways code takes or sends what a visitor enters. No library module above holds one, so a module that does is the kit's. */
const EXFILTRATION = /api\.telegram\.org|discord(?:app)?\.com\/api\/webhooks|sendBeacon|XMLHttpRequest|\bfetch\s*\(|\bWebSocket\b|\bEventSource\b|\bnew\s+Image\b|document\.cookie|\$\.(?:post|ajax|get|getJSON)\b|jQuery\.(?:post|ajax|get)\b|\baxios\b/;
/** And what else a runtime alone never does: read or write a form, the page's content, storage or address (React 19's ReactDOM submits forms itself, so these are no module's proof). */
const APP_CALLS = new RegExp(`${EXFILTRATION.source}|\\bFormData\\b|\\.submit\\s*\\(|localStorage|sessionStorage|innerHTML|outerHTML|insertAdjacentHTML|document\\.write|\\batob\\s*\\(|\\bbtoa\\s*\\(|location\\.(?:href\\s*=|replace|assign)|window\\.open\\s*\\(|querySelector\\s*\\(|getElementById`);
/**
 * And whatever else code needs to show a page or reach a visitor: rendering
 * markup (React, Vue, Angular), any document, address, history or navigator
 * access, event handlers, messages, any reference to `fetch`, a call an
 * imported HTTP client or jQuery makes under any alias (`r.Z.post(…)`,
 * `r.ajax(…)`), loading code (`import()`, `importScripts`, a worker, an
 * image beacon), and code that hides which of these it does (evaluated or
 * built at run time, a global or property reached by a computed or
 * concatenated name, javascript-obfuscator's `_0x` names). Code holding
 * none of these cannot phish; a runtime holds some (it loads chunks with
 * script elements) and is recognized by `RUNTIMES` instead. Not `window`
 * alone: libraries test for it (`typeof window`). When in doubt a pattern
 * belongs here: a miss makes a kit file third-party, a false hit only lets
 * an inert file link as before.
 */
const PAGE_ACCESS = new RegExp(`${APP_CALLS.source}|\\bfetch\\b|\\bdocument\\b|\\blocation\\b|\\bnavigator\\b|\\bhistory\\s*\\.|addEventListener|\\bon(?:Submit|Change|Click|Input|KeyDown|KeyUp)\\b|\\.on\\s*\\(\\s*["'\`]|postMessage|createElement|\\.jsxs?\\b|\\bjsxDEV\\b|createVNode|createElementVNode|createElementBlock|ɵɵelement|\\.(?:post|put|patch|ajax|getJSON|request)\\s*\\(|\\bimport\\s*\\(|\\bimportScripts\\b|\\bWorker\\b|\\bImage\\s*\\(|\\beval\\b|\\bnew\\s+Function\\b|\\bFunction\\s*\\(\\s*[^"')\\s]|\\.constructor\\s*\\.\\s*constructor\\b|\\b(?:window|self|globalThis|top|parent)\\s*\\[|\\[\\s*(["'\`])[\\w$]*\\1\\s*\\+|_0x[0-9a-f]{4,}\\b`);
/** The verdict on a bundle whose own code has no page access. */
export const NO_PAGE_ACCESS = "code without page or network access";

/** Standalone public libraries commonly self-hosted (often reformatted so jsDelivr exact-hash lookup misses). */
const STANDALONE_LIBRARIES: ReadonlyArray<{ library: string; markers: readonly RegExp[] }> = [
	{ library: "jquery", markers: [/\bjQuery\b/, /\bnoConflict\b/, /\bexpando\b/, /\bisReady\b/, /\bajaxTransport\b/] },
	{ library: "layui-layer", markers: [/\blayui-layer\b/, /\blayer-anim\b/, /layer\.css\b/] },
];
/** Kit additions that disqualify a standalone library file: data drops to bots or obfuscated payloads. */
const STANDALONE_KIT_MARKERS = /api\.telegram\.org|discord(?:app)?\.com\/api\/webhooks|_0x[0-9a-f]{4,}\b/;

/** Only files of these bundlers have modules or a runtime the content check reads. */
const BUNDLER_MARK = /webpackChunk|webpackJsonp|__webpack_|TURBOPACK/;

/** What only a webpack or Turbopack runtime file is made of. */
const RUNTIMES: ReadonlyArray<{ label: string; test: (source: string) => boolean }> = [
	{ label: "Turbopack runtime", test: (source) => /globalThis\.TURBOPACK\b/.test(source) && /\bregisterChunk\b/.test(source) && /\bruntimeModuleIds\b/.test(source) },
	{ label: "webpack runtime", test: (source) => /\bwebpack(?:Chunk|Jsonp)[\w$]*/.test(source) && /Symbol\.toStringTag/.test(source) && /\.m\s*=\s*[\w$]+/.test(source) },
];

/** A script's text as JavaScript sees it: where each bracket closes, the commas directly inside each group, and where its comments are. */
/** `close[open]` is where the group opening at `open` closes, -1 when it does not. */
type Structure = { close: Int32Array; commas: Map<number, number[]>; comments: Array<[number, number]>; containers: number[] };

/** After these words a `/` starts a regular expression; after any other word or number it divides. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

const isSpace = (code: number) => code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029;
const isWordCode = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code === 46 || code > 127;

function skipQuoted(source: string, start: number): number {
	const quote = source.charCodeAt(start);
	let index = start + 1;
	while (index < source.length) {
		const code = source.charCodeAt(index);
		if (code === quote) return index + 1;
		index += code === 92 ? 2 : 1;
	}
	return source.length;
}

/** The end of a regular expression literal starting at `start`, or undefined when the `/` cannot start one (a line ends first). */
function skipRegex(source: string, start: number): number | undefined {
	let index = start + 1;
	let inClass = false;
	for (;;) {
		if (index >= source.length) return undefined;
		const code = source.charCodeAt(index);
		if (code === 10 || code === 13) return undefined;
		if (code === 92) index += 2;
		else {
			index += 1;
			if (code === 91) inClass = true;
			else if (code === 93) inClass = false;
			else if (code === 47 && !inClass) break;
		}
	}
	while (index < source.length && source.charCodeAt(index) >= 97 && source.charCodeAt(index) <= 122) index += 1;
	return index;
}

/**
 * Read a (minified) script's brackets, skipping strings, template literals
 * (and code within their `${}`), comments and regular expressions, in one
 * pass. Malformed input still ends: an unclosed group simply has no close.
 */
function scanStructure(source: string): Structure {
	const close = new Int32Array(source.length).fill(-1);
	const commas = new Map<number, number[]>();
	const comments: Array<[number, number]> = [];
	// Objects and arrays in the order they open: where module maps may start.
	const containers: number[] = [];
	// Open groups, innermost last; a template literal's `${` is stored as -(position + 1).
	const stack = new Int32Array(source.length + 1);
	let depth = 0;
	let regexAllowed = true;
	let index = 0;
	// From inside a template literal to its end (code resumes after it) or to a `${` (code resumes inside it).
	const template = (from: number) => {
		let at = from;
		while (at < source.length) {
			const code = source.charCodeAt(at);
			if (code === 92) at += 2;
			else if (code === 96) {
				regexAllowed = false;
				return at + 1;
			} else if (code === 36 && source.charCodeAt(at + 1) === 123) {
				stack[depth++] = -(at + 2);
				regexAllowed = true;
				return at + 2;
			} else at += 1;
		}
		return at;
	};
	while (index < source.length) {
		const code = source.charCodeAt(index);
		const next = source.charCodeAt(index + 1);
		if (isSpace(code)) {
			index += 1;
		} else if (code === 47 && next === 47) {
			const end = source.indexOf("\n", index);
			const stop = end < 0 ? source.length : end;
			comments.push([index, stop]);
			index = stop;
		} else if (code === 47 && next === 42) {
			const end = source.indexOf("*/", index + 2);
			const stop = end < 0 ? source.length : end + 2;
			comments.push([index, stop]);
			index = stop;
		} else if (code === 34 || code === 39) {
			index = skipQuoted(source, index);
			regexAllowed = false;
		} else if (code === 96) {
			index = template(index + 1);
		} else if (code === 47 && regexAllowed) {
			const end = skipRegex(source, index);
			index = end ?? index + 1;
			regexAllowed = end === undefined;
		} else if (code === 123 || code === 91 || code === 40) {
			stack[depth++] = index;
			if (code !== 40) containers.push(index);
			regexAllowed = true;
			index += 1;
		} else if (code === 125 || code === 93 || code === 41) {
			const open = depth > 0 ? stack[--depth]! : undefined;
			if (open !== undefined && open < 0) {
				index = template(index + 1);
				continue;
			}
			if (open !== undefined) close[open] = index;
			regexAllowed = code === 125;
			index += 1;
		} else if (code === 44) {
			const open = depth > 0 ? stack[depth - 1]! : -1;
			if (open >= 0) {
				const group = commas.get(open);
				if (group) group.push(index);
				else commas.set(open, [index]);
			}
			regexAllowed = true;
			index += 1;
		} else if (isWordCode(code)) {
			const start = index;
			while (index < source.length && isWordCode(source.charCodeAt(index))) index += 1;
			// Only a short word can be a keyword: no copy of a long identifier or number.
			regexAllowed = index - start <= 10 && BEFORE_EXPRESSION.has(source.slice(start, index));
		} else {
			regexAllowed = true;
			index += 1;
		}
	}
	return { close, commas, comments, containers };
}

/** The elements of the group opening at `open`, as [start, end) ranges between its commas. */
function* elementsOf(structure: Structure, open: number): Generator<[number, number]> {
	const close = structure.close[open] ?? -1;
	if (close < 0) return;
	const commas = structure.commas.get(open) ?? [];
	let start = open + 1;
	for (let index = 0; index <= commas.length; index += 1) {
		const end = index < commas.length ? commas[index]! : close;
		yield [start, end];
		start = end + 1;
	}
}

/** A module factory, matched where an element starts: `function(e,t,n){`, `(e,t,n)=>{` or `e=>`. */
const FACTORY = /\s*(?:function\b|async\b|\([\w$,\s]*\)\s*=>|[\w$]+\s*=>)/y;
/** A webpack module map's key, matched where an element starts: a number or a string such as a path. */
const MODULE_KEY = /\s*(\d+|"[^"]*"|'[^']*')\s*:/y;
const MODULE_ID = /\s*(\d+|"[^"]*")/y;
/** A Turbopack chunk: `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push([script, id, factory, …])`. */
const TURBOPACK_CHUNK = /^\s*(?:"use strict";)?\s*\(globalThis\.TURBOPACK\s*\|\|\s*\(globalThis\.TURBOPACK\s*=\s*\[\]\)\)\.push\(\[/;
/** How a Turbopack chunk names its own script element, first in its push: the bundler's, not page access. */
const TURBOPACK_SCRIPT = /^(\s*(?:"use strict";)?\s*\(globalThis\.TURBOPACK\s*\|\|\s*\(globalThis\.TURBOPACK\s*=\s*\[\]\)\)\.push\(\[)\s*"object"\s*==\s*typeof document\s*\?\s*document\.currentScript\s*:\s*void 0\s*,/;

const matchesAt = (pattern: RegExp, source: string, at: number, end: number) => {
	pattern.lastIndex = at;
	const match = pattern.exec(source);
	return match && match.index + match[0].length <= end ? match : null;
};

function isBlank(source: string, start: number, end: number): boolean {
	for (let index = start; index < end; index += 1) if (!isSpace(source.charCodeAt(index))) return false;
	return true;
}

type Module = { id: string; start: number; end: number };

/**
 * The modules a bundle file is made of: the factories of a Turbopack chunk,
 * and of every webpack module map (an object of id → factory, or an array of
 * factories), the outermost ones only.
 */
function bundleModules(source: string, structure: Structure): Module[] {
	const modules: Module[] = [];
	const turbopack = TURBOPACK_CHUNK.exec(source);
	if (turbopack) {
		let id = "";
		for (const [start, end] of [...elementsOf(structure, turbopack[0].length - 1)].slice(1)) {
			const named = matchesAt(MODULE_ID, source, start, end);
			if (named && isBlank(source, named.index + named[0].length, end)) id = named[1]!;
			else if (matchesAt(FACTORY, source, start, end)) modules.push({ id, start, end });
		}
		return modules;
	}
	let coveredUntil = -1;
	for (const open of structure.containers) {
		const close = structure.close[open]!;
		if (open < coveredUntil || close < 0) continue;
		const bracket = source.charCodeAt(open);
		// Every element must be a module (or blank: an array's hole, a trailing comma); one that is not makes this an ordinary object or array.
		const entries: Module[] = [];
		let map = true;
		for (const [start, end] of elementsOf(structure, open)) {
			if (isBlank(source, start, end)) continue;
			const key = bracket === 123 ? matchesAt(MODULE_KEY, source, start, end) : undefined;
			if (key === null || !matchesAt(FACTORY, source, key ? key.index + key[0].length : start, end)) {
				map = false;
				break;
			}
			entries.push({ id: key?.[1] ?? "", start, end });
		}
		if (!map || !entries.length) continue;
		modules.push(...entries);
		coveredUntil = close;
	}
	return modules;
}

/** The module's code without its comments. */
function codeWithoutComments(source: string, comments: ReadonlyArray<[number, number]>, start: number, end: number): string {
	let code = "";
	let at = start;
	// Comments are in source order: find the first that may overlap the module.
	let low = 0;
	let high = comments.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (comments[middle]![1] <= start) low = middle + 1;
		else high = middle;
	}
	for (let index = low; index < comments.length && comments[index]![0] < end; index += 1) {
		const [from, to] = comments[index]!;
		code += source.slice(at, Math.max(at, from));
		at = Math.max(at, to);
	}
	return code + source.slice(Math.min(at, end), end);
}

/** The package a module is, by its id (`./node_modules/react-dom/…`, `[project]/node_modules/…`) or by its code; never one that takes or sends data. */
function moduleLibrary(id: string, code: string): string | undefined {
	if (EXFILTRATION.test(code)) return undefined;
	// A Windows build names it with backslashes, escaped in the id's string literal.
	const named = /node_modules[\\/]+((?:@[\w.-]+[\\/]+)?[\w.-]+)/.exec(id)?.[1];
	if (named) return named.replaceAll(/[\\/]+/g, "/");
	return LIBRARY_SIGNATURES.find((signature) => signature.test.test(code))?.library;
}

type Composition = {
	modules: Array<{ id: string; bytes: number; library?: string }>;
	/** The bytes outside the modules. */
	outside: number;
	/** The app's own code: every module of no recognized library, and the code outside the modules. */
	own: string[];
};

function readBundle(source: string): Composition {
	const structure = scanStructure(source);
	const own: string[] = [];
	let at = 0;
	const modules = bundleModules(source, structure).map((module) => {
		own.push(at ? source.slice(at, module.start) : source.slice(0, module.start).replace(TURBOPACK_SCRIPT, "$1"));
		at = module.end;
		const code = source.slice(module.start, module.end);
		const library = moduleLibrary(module.id, codeWithoutComments(source, structure.comments, module.start, module.end));
		if (!library) own.push(code);
		return { id: module.id, bytes: Buffer.byteLength(code), ...(library ? { library } : {}) };
	});
	own.push(source.slice(at));
	return { modules, outside: Buffer.byteLength(source) - modules.reduce((sum, module) => sum + module.bytes, 0), own };
}

/** A bundle's modules, each with its size and the library it is (none for the app's own), and the bytes outside them. */
export function bundleComposition(source: string): Omit<Composition, "own"> {
	const { modules, outside } = readBundle(source);
	return { modules, outside };
}

/**
 * Whether `source` is a single top-level IIFE expression (e.g.
 * `!function(e,t){...}(window)` or `(function(e,t){...})(window)`) with no
 * extra top-level statements before or after it. Any payload appended to or
 * prepended before a standalone library breaks this shape.
 */
function isSingleTopLevelIife(source: string, structure: Structure): boolean {
	const commentAt = (at: number): [number, number] | undefined => {
		let low = 0;
		let high = structure.comments.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			const start = structure.comments[middle]![0];
			if (start < at) low = middle + 1;
			else if (start > at) high = middle;
			else return structure.comments[middle];
		}
		return undefined;
	};
	const skipIgnored = (at: number): number => {
		let index = at;
		for (;;) {
			while (index < source.length && isSpace(source.charCodeAt(index))) index += 1;
			const comment = commentAt(index);
			if (comment) {
				index = comment[1];
				continue;
			}
			return index;
		}
	};
	const skipFunctionExpression = (start: number): number => {
		if (!source.startsWith("function", start)) return -1;
		const afterKeyword = start + "function".length;
		if (afterKeyword < source.length && isWordCode(source.charCodeAt(afterKeyword))) return -1;
		let index = skipIgnored(afterKeyword);
		while (index < source.length && isWordCode(source.charCodeAt(index))) index += 1;
		index = skipIgnored(index);
		if (source[index] !== "(") return -1;
		const paramsClose = structure.close[index] ?? -1;
		if (paramsClose < 0) return -1;
		index = skipIgnored(paramsClose + 1);
		if (source[index] !== "{") return -1;
		const bodyClose = structure.close[index] ?? -1;
		return bodyClose < 0 ? -1 : skipIgnored(bodyClose + 1);
	};
	let index = skipIgnored(0);
	while (index < source.length && (source[index] === ";" || source[index] === "!" || source[index] === "+" || source[index] === "-" || source[index] === "~")) {
		index = skipIgnored(index + 1);
	}
	if (source[index] === "(") {
		const outerClose = structure.close[index] ?? -1;
		if (outerClose < 0) return false;
		index = skipFunctionExpression(skipIgnored(index + 1));
		if (index < 0) return false;
		if (index === outerClose) {
			index = skipIgnored(outerClose + 1);
			if (source[index] !== "(") return false;
			const callClose = structure.close[index] ?? -1;
			if (callClose < 0) return false;
			index = skipIgnored(callClose + 1);
		} else if (source[index] === "(") {
			const callClose = structure.close[index] ?? -1;
			if (callClose < 0) return false;
			index = skipIgnored(callClose + 1);
			if (index !== outerClose) return false;
			index = skipIgnored(outerClose + 1);
		} else {
			return false;
		}
	} else {
		index = skipFunctionExpression(index);
		if (index < 0 || source[index] !== "(") return false;
		const callClose = structure.close[index] ?? -1;
		if (callClose < 0) return false;
		index = skipIgnored(callClose + 1);
	}
	while (index < source.length && source[index] === ";") index = skipIgnored(index + 1);
	return index === source.length;
}

/** Recognizes an unmodified single-IIFE standalone library distribution (e.g. self-hosted jQuery or Layui layer) by its comment-stripped code. */
function standaloneLibrary(source: string): string | undefined {
	const candidate = STANDALONE_LIBRARIES.find(({ markers }) => markers.every((marker) => marker.test(source)));
	if (!candidate) return undefined;
	const structure = scanStructure(source);
	if (!isSingleTopLevelIife(source, structure)) return undefined;
	const code = codeWithoutComments(source, structure.comments, 0, source.length);
	if (STANDALONE_KIT_MARKERS.test(code)) return undefined;
	return candidate.markers.every((marker) => marker.test(code)) ? candidate.library : undefined;
}

/**
 * The content verdict on a script: what third-party code it is when it
 * holds nothing of its own (e.g. "react, react-dom, scheduler" for Next.js's
 * framework chunk, "webpack runtime", `NO_PAGE_ACCESS`, or a standalone
 * single-IIFE distribution like "jquery" or "layui-layer"); null when it is
 * a bundler's file that holds the app's own code (code of no recognized
 * library beyond a re-export or glue, or beyond a runtime alone, that has
 * page access); undefined when it is no bundler file or recognized
 * standalone library, which its content cannot judge.
 */
export function thirdPartyBundle(body: Buffer | string): string | null | undefined {
	const source = typeof body === "string" ? body : body.toString("utf8");
	if (!BUNDLER_MARK.test(source)) return standaloneLibrary(source);
	const { modules, outside, own } = readBundle(source);
	if (modules.length) {
		const libraries = [...new Set(modules.flatMap((module) => module.library ?? []))].sort();
		if (libraries.length && outside < MAX_GLUE_BYTES && modules.every((module) => module.library || module.bytes <= MAX_REEXPORT_BYTES)) return libraries.join(", ");
	} else if (Buffer.byteLength(source) <= MAX_RUNTIME_BYTES && !APP_CALLS.test(source)) {
		const runtime = RUNTIMES.find(({ test }) => test(source));
		if (runtime) return runtime.label;
	}
	return own.some((code) => PAGE_ACCESS.test(code)) ? null : NO_PAGE_ACCESS;
}
