import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeShareCard } from "../src/lib/seo/share_card";

const BANNER_4K_SIZE = { width: 3840, height: 2016 };
const outPath = join(process.cwd(), "public/social-banner-4k.png");

const response = homeShareCard(BANNER_4K_SIZE);
const bytes = Buffer.from(await response.arrayBuffer());
writeFileSync(outPath, bytes);
console.log(`Wrote ${outPath} (${BANNER_4K_SIZE.width}x${BANNER_4K_SIZE.height}, ${bytes.length} bytes)`);
