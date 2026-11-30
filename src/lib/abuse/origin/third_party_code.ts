/**
 * Recognize script files that are not a kit's own code but what a build tool
 * emits the same way for every app built with it: the framework, runtime and
 * vendor chunks of Next.js, Turbopack, webpack, Gatsby, Angular, Create React
 * App, Vue CLI and Vite. Two unrelated sites built with the same versions
 * serve them byte for byte (Next.js's `framework-*.js` is React and ReactDOM
 * and nothing else), so sharing one says nothing about who runs a site. The
 * kit's own code lives in the other chunks of its build, which still link.
 *
 * Two signals, each enough on its own:
 *
 * - the content (`thirdPartyBundle`), read when the capture has the bytes: a
 *   chunk whose modules are all recognized libraries (React, ReactDOM,
 *   scheduler, prop-types, core-js, regenerator; or modules whose id names
 *   `node_modules`) apart from glue smaller than a kit file can be, or a file
 *   that is a bundler's runtime alone. It holds whatever the file is called.
 * - the path (`thirdPartyBuildFile`), for files captured before the content
 *   was read and for urlscan's resources, whose bytes are not at hand: the
 *   chunk names build tools give their framework, runtime, polyfill and vendor
 *   chunks.
 */

/** Unrecognized code below this many bytes is glue (a re-export, a chunk's push call), too little to be any kit's: the size a kit file must have. */
const MAX_GLUE_BYTES = 1_024;
/** A bundler's runtime is a few KiB (webpack 2–6, Turbopack 10–12); a larger file that looks like one carries an app. */
const MAX_RUNTIME_BYTES = 24 * 1024;

/** The hash part of an emitted file name: hex (webpack, Next.js), base36 (Turbopack) or base64url (Vite, esbuild). */
const HASH = String.raw`[A-Za-z0-9_-]{6,}`;

/**
 * Chunk names a build tool gives files that only ever hold its framework,
 * runtime, polyfills or vendor libraries, as path suffixes (any base path or
 * asset prefix before them).
 */
const BUILD_FILES: ReadonlyArray<{ path: RegExp; label: string }> = [
	{ path: new RegExp(String.raw`/_next/static/chunks/(framework|main-app|main|webpack|polyfills|turbopack|react-refresh|amp)-${HASH}\.js$`), label: "Next.js $1 chunk" },
	{ path: new RegExp(String.raw`/_next/static/chunks/pages/(_app|_error)-${HASH}\.js$`), label: "Next.js pages/$1 chunk" },
	{ path: new RegExp(String.raw`/_next/static/chunks/app/(_not-found|global-error)(?:/page)?-${HASH}\.js$`), label: "Next.js app/$1 chunk" },
	{ path: new RegExp(String.raw`/(framework|webpack-runtime|polyfill)-${HASH}\.js$`), label: "Gatsby $1 chunk" },
	{ path: new RegExp(String.raw`/(runtime|polyfills)[.-]${HASH}\.js$`), label: "Angular $1 chunk" },
	{ path: new RegExp(String.raw`/static/js/runtime-main\.${HASH}\.js$`), label: "Create React App runtime chunk" },
	{ path: new RegExp(String.raw`/js/chunk-vendors\.${HASH}\.js$`), label: "Vue CLI vendor chunk" },
	{ path: new RegExp(String.raw`/assets/(?:chunks/)?(framework|vendors?|[a-z]+-vendors?|modulepreload-polyfill|polyfills(?:-legacy)?)[.-]${HASH}\.js$`), label: "Vite $1 chunk" },
	{ path: new RegExp(String.raw`/vendors~[\w~.-]+\.js$`), label: "webpack vendor chunk" },
];

/** The build tool's own chunk a script URL names, e.g. "Next.js framework chunk"; undefined for any other file. */
export function thirdPartyBuildFile(url: string): string | undefined {
	let pathname: string;
	try {
		pathname = new URL(url).pathname;
	} catch {
		return undefined;
	}
	for (const { path, label } of BUILD_FILES) {
		const match = path.exec(pathname);
		if (match) return label.replace("$1", match[1] ?? "");
	}
	return undefined;
}

/**
 * Strings and shapes only a library's own module has; a kit's module
 * using the library calls it, it never contains these. All of them are
 * CommonJS packages, which webpack and Turbopack keep as modules of their own
 * (never concatenated into an app's module).
 */
const LIBRARY_SIGNATURES: ReadonlyArray<{ library: string; test: RegExp }> = [
	{ library: "react-dom", test: /__reactFiber\$|__reactContainer\$|__REACT_DEVTOOLS_GLOBAL_HOOK__\.checkDCE/ },
	{ library: "react", test: /["']react\.(?:transitional\.)?element["']/ },
	{ library: "scheduler", test: /\.unstable_scheduleCallback\s*=/ },
	{ library: "prop-types", test: /SECRET_DO_NOT_PASS_THIS_OR_YOU_WILL_BE_FIRED/ },
	{ library: "object-assign", test: /Object\.assign cannot be called with null or undefined/ },
	{ library: "regenerator-runtime", test: /Generator is already running/ },
	{ library: "core-js", test: /__core-js_shared__|Denis Pushkarev/ },
];

/** What only a webpack or Turbopack runtime file is made of; calls a kit makes to take or send data never appear in one. */
const RUNTIMES: ReadonlyArray<{ label: string; test: (source: string) => boolean }> = [
	{ label: "Turbopack runtime", test: (source) => /globalThis\.TURBOPACK\b/.test(source) && /\bregisterChunk\b/.test(source) && /\bruntimeModuleIds\b/.test(source) },
	{ label: "webpack runtime", test: (source) => /\bwebpack(?:Chunk|Jsonp)[\w$]*/.test(source) && /Symbol\.toStringTag/.test(source) && /\.m\s*=\s*[\w$]+/.test(source) },
];
const KIT_CALLS = /\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|innerHTML|\batob\s*\(|api\.telegram|\.submit\s*\(/;

/** A script's text as JavaScript sees it: where each bracket closes, and the commas directly inside each group. */
type Structure = { close: Map<number, number>; commas: Map<number, number[]> };

/** After these words a `/` starts a regular expression; after any other word or number it divides. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

function skipQuoted(source: string, start: number): number {
	const quote = source[start];
	let index = start + 1;
	while (index < source.length && source[index] !== quote) index += source[index] === "\\" ? 2 : 1;
	return index + 1;
}

/** The end of a regular expression literal starting at `start`, or undefined when the `/` cannot start one (a line ends first). */
function skipRegex(source: string, start: number): number | undefined {
	let index = start + 1;
	let inClass = false;
	while (index < source.length) {
		const char = source[index]!;
		if (char === "\n") return undefined;
		if (char === "\\") index += 2;
		else {
			if (char === "[") inClass = true;
			else if (char === "]") inClass = false;
			else if (char === "/" && !inClass) break;
			index += 1;
		}
	}
	index += 1;
	while (index < source.length && /[a-z]/.test(source[index]!)) index += 1;
	return index;
}

/**
 * Read a (minified) script's brackets, skipping strings, template literals
 * (and code within their `${}`), comments and regular expressions. Malformed
 * input still ends: an unclosed group simply has no close.
 */
function scanStructure(source: string): Structure {
	const close = new Map<number, number>();
	const commas = new Map<number, number[]>();
	const stack: Array<{ at: number; template: boolean }> = [];
	let regexAllowed = true;
	let index = 0;
	// From inside a template literal to its end (code resumes after it) or to a `${` (code resumes inside it).
	const template = (from: number) => {
		let at = from;
		while (at < source.length) {
			const char = source[at];
			if (char === "\\") at += 2;
			else if (char === "`") {
				regexAllowed = false;
				return at + 1;
			} else if (char === "$" && source[at + 1] === "{") {
				stack.push({ at: at + 1, template: true });
				regexAllowed = true;
				return at + 2;
			} else at += 1;
		}
		return at;
	};
	while (index < source.length) {
		const char = source[index]!;
		if (/\s/.test(char)) {
			index += 1;
		} else if (char === "/" && source[index + 1] === "/") {
			const end = source.indexOf("\n", index);
			index = end < 0 ? source.length : end;
		} else if (char === "/" && source[index + 1] === "*") {
			const end = source.indexOf("*/", index + 2);
			index = end < 0 ? source.length : end + 2;
		} else if (char === "\"" || char === "'") {
			index = skipQuoted(source, index);
			regexAllowed = false;
		} else if (char === "`") {
			index = template(index + 1);
		} else if (char === "/" && regexAllowed && skipRegex(source, index) !== undefined) {
			index = skipRegex(source, index)!;
			regexAllowed = false;
		} else if (char === "{" || char === "[" || char === "(") {
			stack.push({ at: index, template: false });
			regexAllowed = true;
			index += 1;
		} else if (char === "}" || char === "]" || char === ")") {
			const open = stack.pop();
			if (open?.template) {
				index = template(index + 1);
				continue;
			}
			if (open) close.set(open.at, index);
			regexAllowed = char === "}";
			index += 1;
		} else if (char === ",") {
			const open = stack.at(-1);
			if (open && !open.template) {
				const group = commas.get(open.at);
				if (group) group.push(index);
				else commas.set(open.at, [index]);
			}
			regexAllowed = true;
			index += 1;
		} else if (/[\w$]/.test(char)) {
			const word = /^[\w$.]+/.exec(source.slice(index, index + 64))![0];
			regexAllowed = BEFORE_EXPRESSION.has(word);
			index += word.length;
		} else {
			regexAllowed = true;
			index += 1;
		}
	}
	return { close, commas };
}

/** The elements of the group opening at `open`, as [start, end) ranges between its commas. */
function elementsOf(structure: Structure, open: number): Array<[number, number]> {
	const end = structure.close.get(open);
	if (end === undefined) return [];
	const bounds = [open, ...structure.commas.get(open) ?? [], end];
	return bounds.slice(1).map((bound, index) => [bounds[index]! + 1, bound]);
}

/** A module factory: `function(e,t,n){`, `(e,t,n)=>{` or `e=>`. */
const FACTORY = /^\s*(?:function\b|async\b|\([\w$,\s]*\)\s*=>|[\w$]+\s*=>)/;
/** A module of a webpack module map: its id (a number or a string such as a path) and its factory. */
const MODULE_ENTRY = /^\s*(\d+|"[^"]*"|'[^']*')\s*:/;
/** A Turbopack chunk: `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push([script, id, factory, …])`. */
const TURBOPACK_CHUNK = /^\s*(?:"use strict";)?\s*\(globalThis\.TURBOPACK\s*\|\|\s*\(globalThis\.TURBOPACK\s*=\s*\[\]\)\)\.push\(\[/;

type Module = { id: string; start: number; end: number };

/**
 * The modules a bundle chunk is made of: the factories of a Turbopack chunk,
 * and of every webpack module map (an object of id → factory, or an array of
 * factories), the outermost ones only. A file that is not built from modules
 * (a flat Rollup bundle, a hand-written script) has none.
 */
function bundleModules(source: string, structure: Structure): Module[] {
	const modules: Module[] = [];
	const turbopack = TURBOPACK_CHUNK.exec(source);
	if (turbopack) {
		const open = turbopack[0].length - 1;
		let id = "";
		for (const [start, end] of elementsOf(structure, open).slice(1)) {
			const element = source.slice(start, end);
			if (/^\s*(?:\d+|"[^"]*")\s*$/.test(element)) id = element.trim();
			else if (FACTORY.test(element)) modules.push({ id, start, end });
		}
		return modules;
	}
	const opens = [...structure.close.keys()].filter((open) => source[open] === "{" || source[open] === "[").sort((a, b) => a - b);
	let coveredUntil = -1;
	for (const open of opens) {
		if (open < coveredUntil) continue;
		const elements = elementsOf(structure, open).filter(([start, end]) => source.slice(start, end).trim() !== "");
		if (!elements.length) continue;
		const entries = elements.map(([start, end]) => {
			const element = source.slice(start, end);
			if (source[open] === "[") return FACTORY.test(element) ? { id: "", start, end } : undefined;
			const key = MODULE_ENTRY.exec(element);
			return key && FACTORY.test(element.slice(key[0].length)) ? { id: key[1]!, start, end } : undefined;
		});
		if (entries.some((entry) => entry === undefined)) continue;
		modules.push(...entries as Module[]);
		coveredUntil = structure.close.get(open)!;
	}
	return modules;
}

/** The package a module is, by its id (`./node_modules/react-dom/…`, `[project]/node_modules/…`) or its content. */
function moduleLibrary(id: string, code: string): string | undefined {
	const named = /node_modules[\\/]((?:@[\w.-]+[\\/])?[\w.-]+)/.exec(id)?.[1];
	if (named) return named.replace("\\", "/");
	return LIBRARY_SIGNATURES.find((signature) => signature.test.test(code))?.library;
}

/**
 * What third-party code a script is when it holds nothing of its own, e.g.
 * "react, react-dom, scheduler" for Next.js's framework chunk, or "webpack
 * runtime"; undefined when it holds code of the app or kit that built it (or
 * cannot be told apart from such code: a flat bundle).
 */
export function thirdPartyBundle(body: Buffer | string): string | undefined {
	const source = typeof body === "string" ? body : body.toString("utf8");
	const structure = scanStructure(source);
	const modules = bundleModules(source, structure);
	if (!modules.length) {
		if (Buffer.byteLength(source) > MAX_RUNTIME_BYTES || KIT_CALLS.test(source)) return undefined;
		return RUNTIMES.find((runtime) => runtime.test(source))?.label;
	}
	const libraries = new Set<string>();
	let own = Buffer.byteLength(source);
	for (const module of modules) {
		const code = source.slice(module.start, module.end);
		const library = moduleLibrary(module.id, code);
		if (library === undefined) continue;
		libraries.add(library);
		own -= Buffer.byteLength(code);
	}
	return libraries.size && own < MAX_GLUE_BYTES ? [...libraries].sort().join(", ") : undefined;
}
