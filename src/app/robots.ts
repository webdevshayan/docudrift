import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

/**
 * robots.txt (docs/perf-seo-review.md §SEO): only the landing page is public —
 * everything else is auth-gated (/dashboard*) or machine/API surface (/api)
 * or a private-beta gate (/signin). Disallowed routes still render when hit
 * directly; this only steers crawlers, and dashboard pages additionally send
 * a noindex meta via their `metadata` export.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api/", "/dashboard", "/dashboard/", "/signin"],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
