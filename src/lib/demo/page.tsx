import { renderToString } from "react-dom/server";
import { DemoView, type DemoPage } from "./view";

export function renderDemo(page: DemoPage): Response {
	// Hand React the same JSON representation (including dates and IDs) for server and browser rendering.
	const data = JSON.stringify(page).replaceAll("<", "\\u003c");
	const view = renderToString(<DemoView {...JSON.parse(data)} />);
	return new Response(`<!doctype html>
<html lang="${page.lang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Local demo · Phishing Support</title>
<link rel="stylesheet" href="/demo.css"><link rel="icon" href="data:,">
</head><body><div id="app">${view}</div>
<script id="demo-data" type="application/json">${data}</script>
<script type="module" src="/demo.js"></script>
</body></html>`, { headers: {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-dns-prefetch-control": "off",
		"content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin allow-scripts allow-downloads",
	} });
}
