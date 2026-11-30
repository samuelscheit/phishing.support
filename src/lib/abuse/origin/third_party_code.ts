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
 *   library (re-exports aside), or a bundler runtime alone, is third-party;
 *   any other bundle file is the app's own code, whatever it is called
 *   (unless a build tool's chunk name says otherwise). A file of no bundler
 *   (a flat Rollup or hand-written script) cannot be judged by its content.
 * - `thirdPartyScript` combines that verdict with the file's name: the name a
 *   build tool gives its framework, runtime and vendor chunks is final (no
 *   build puts the app's code there; Next.js's `main-*.js` is its client
 *   router, whose modules no library signature names), else the content
 *   verdict. Linking, the kit sibling search and liveness all use it.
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
];

/** Public libraries a site may host itself, by their distribution file names. */
const LIBRARY_NAMES = String.raw`jquery|bootstrap|popper|lodash|underscore|react|react-dom|vue|angular|moment|axios|modernizr|polyfills?|core-js|swiper|slick|owl\.carousel|select2|gsap|font-?awesome|lazysizes|recaptcha|hcaptcha|turnstile|cookieconsent|wp-emoji|wp-embed`;
/** `jquery.min.js`, `jquery-3.7.1.min.js`, `react-dom.production.min.js`, `bootstrap.bundle.js`; never `react-login.js`. */
const LIBRARY_FILE = new RegExp(String.raw`/(${LIBRARY_NAMES})(?:[.-](?:min|slim|bundle|full|umd|esm|global|prod|production|dev|development|release|v?\d[\w.]*))*\.js$`, "i");
/** A library's or a CMS core's directory: `/vendor/jquery/…`, `/wp-includes/…`, `/node_modules/…`. */
const LIBRARY_DIRECTORY = new RegExp(String.raw`/(${LIBRARY_NAMES}|wp-includes|wp-content/plugins|node_modules|cdn-cgi)/`, "i");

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
 * calls it and never holds these. All are CommonJS packages, which webpack
 * and Turbopack keep as modules of their own (never concatenated with an
 * app's module). Matched with comments left out, so a comment naming one
 * proves nothing. Helpers Babel inlines into the app's own modules
 * (regenerator, object spread) are deliberately not among them.
 */
const LIBRARY_SIGNATURES: ReadonlyArray<{ library: string; test: RegExp }> = [
	{ library: "react-dom", test: /"__react(?:Fiber|Container)\$"|__REACT_DEVTOOLS_GLOBAL_HOOK__\.checkDCE/ },
	{ library: "react", test: /["']react\.(?:transitional\.)?element["']/ },
	{ library: "scheduler", test: /\.unstable_scheduleCallback\s*=/ },
	{ library: "prop-types", test: /SECRET_DO_NOT_PASS_THIS_OR_YOU_WILL_BE_FIRED/ },
	{ library: "object-assign", test: /Object\.assign cannot be called with null or undefined/ },
	{ library: "core-js", test: /__core-js_shared__|Denis Pushkarev/ },
];

/** Ways code takes or sends what a visitor enters. No library module above holds one, so a module that does is the kit's. */
const EXFILTRATION = /api\.telegram\.org|discord(?:app)?\.com\/api\/webhooks|sendBeacon|XMLHttpRequest|\bfetch\s*\(|\bWebSocket\b|\bEventSource\b|\bnew\s+Image\b|document\.cookie|\$\.(?:post|ajax|get|getJSON)\b|jQuery\.(?:post|ajax|get)\b|\baxios\b/;
/** And what else a runtime alone never does: read or write a form, the page's content, storage or address (React 19's ReactDOM submits forms itself, so these are no module's proof). */
const APP_CALLS = new RegExp(`${EXFILTRATION.source}|\\bFormData\\b|\\.submit\\s*\\(|localStorage|sessionStorage|innerHTML|outerHTML|insertAdjacentHTML|document\\.write|\\batob\\s*\\(|\\bbtoa\\s*\\(|location\\.(?:href\\s*=|replace|assign)|window\\.open\\s*\\(|querySelector\\s*\\(|getElementById`);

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

/** A bundle's modules, each with its size and the library it is (none for the app's own), and the bytes outside them. */
export function bundleComposition(source: string): { modules: Array<{ id: string; bytes: number; library?: string }>; outside: number } {
	const structure = scanStructure(source);
	const modules = bundleModules(source, structure).map((module) => {
		const bytes = Buffer.byteLength(source.slice(module.start, module.end));
		const library = moduleLibrary(module.id, codeWithoutComments(source, structure.comments, module.start, module.end));
		return { id: module.id, bytes, ...(library ? { library } : {}) };
	});
	return { modules, outside: Buffer.byteLength(source) - modules.reduce((sum, module) => sum + module.bytes, 0) };
}

/**
 * The content verdict on a script: what third-party code it is when it
 * holds nothing of its own (e.g. "react, react-dom, scheduler" for Next.js's
 * framework chunk, or "webpack runtime"); null when it is a bundler's file
 * that holds the app's own code (any module of no recognized library beyond a
 * re-export, or a runtime that also reads, writes or sends what the page
 * shows); undefined when it is no webpack or Turbopack file, which its
 * content cannot judge.
 */
export function thirdPartyBundle(body: Buffer | string): string | null | undefined {
	const source = typeof body === "string" ? body : body.toString("utf8");
	if (!BUNDLER_MARK.test(source)) return undefined;
	const { modules, outside } = bundleComposition(source);
	if (!modules.length) {
		if (Buffer.byteLength(source) > MAX_RUNTIME_BYTES || APP_CALLS.test(source)) return null;
		return RUNTIMES.find((runtime) => runtime.test(source))?.label ?? null;
	}
	if (outside >= MAX_GLUE_BYTES || modules.some((module) => !module.library && module.bytes > MAX_REEXPORT_BYTES)) return null;
	const libraries = [...new Set(modules.flatMap((module) => module.library ?? []))].sort();
	return libraries.length ? libraries.join(", ") : null;
}
