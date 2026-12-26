import { chromium } from "patchright";

/** The browser for local fixtures. Patchright resolves its pinned build for this OS and CPU. */
export const localChromium = process.env.PHISHING_TEST_CHROMIUM?.trim() || chromium.executablePath();
