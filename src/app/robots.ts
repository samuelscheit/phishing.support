import type { MetadataRoute } from "next";
import { absoluteUrl, SITE_URL } from "@/lib/seo/site";

export default function robots(): MetadataRoute.Robots {
	return {
		rules: {
			userAgent: "*",
			allow: "/",
			// The API answers machines.
			disallow: ["/api/"],
		},
		sitemap: absoluteUrl("/sitemap.xml"),
		host: SITE_URL,
	};
}
