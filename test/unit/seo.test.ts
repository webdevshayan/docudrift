import { describe, it, expect } from "vitest";

/**
 * SEO surface (docs/perf-seo-review.md §SEO): the landing page is the only
 * indexable page — it must carry full metadata (title, description, canonical,
 * OpenGraph, Twitter card). robots.txt disallows the auth-gated dashboard,
 * the API surface, and the sign-in gate; the sitemap lists the landing only.
 */

describe("landing metadata (the only indexable page)", () => {
  it("exports title, description, canonical, OpenGraph and Twitter metadata", async () => {
    const { metadata } = await import("@/app/page");
    expect(metadata?.title).toContain("DocuDrift");
    expect(typeof metadata?.description).toBe("string");
    expect((metadata?.description ?? "").length).toBeGreaterThan(40);
    expect(metadata?.alternates?.canonical).toBe("https://docudrift.vercel.app/");
    expect(metadata?.openGraph?.title).toContain("DocuDrift");
    expect(metadata?.openGraph?.url).toBe("https://docudrift.vercel.app/");
    const twitter = metadata?.twitter as { card?: string } | undefined;
    expect(twitter?.card).toBe("summary");
  });

  it("robots + sitemap share the canonical production origin", async () => {
    const { SITE_URL } = await import("@/lib/site");
    expect(SITE_URL).toBe("https://docudrift.vercel.app");
  });
});

describe("robots.txt (crawler steering)", () => {
  it("allows the landing, disallows /api/, /dashboard, /signin, and points at the sitemap", async () => {
    const robots = (await import("@/app/robots")).default();
    const rules = robots.rules as Array<{ userAgent: string; allow: string; disallow: string[] }>;
    const r = rules[0]!;
    expect(r).toBeDefined();
    expect(r.userAgent).toBe("*");
    expect(r.allow).toBe("/");
    expect(r.disallow).toContain("/api/");
    expect(r.disallow).toContain("/dashboard");
    expect(r.disallow).toContain("/dashboard/");
    expect(r.disallow).toContain("/signin");
    expect(robots.sitemap).toBe("https://docudrift.vercel.app/sitemap.xml");
  });
});

describe("sitemap.xml", () => {
  it("lists exactly the landing page — auth-gated pages never appear", async () => {
    const sitemap = (await import("@/app/sitemap")).default();
    expect(sitemap).toHaveLength(1);
    expect(sitemap[0]?.url).toBe("https://docudrift.vercel.app/");
  });
});
