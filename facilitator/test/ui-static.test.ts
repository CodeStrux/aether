import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

const uiDirectory = resolve(import.meta.dirname, "..", "..", "ui");

describe("facilitator static UI", () => {
  it.each([
    ["/", "text/html", "Bazaar"],
    ["/status", "text/html", "Channel"],
    ["/tokens.css", "text/css", "--accent"],
    ["/catalog.js", "text/javascript", "/discovery/search"],
    ["/metrics-history.json", "application/json", "ndcgAt10"],
  ])("serves %s from an explicit UI directory", async (path, contentType, marker) => {
    const response = await createApp({ uiDirectory }).request(path);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(contentType);
    expect(await response.text()).toContain(marker);
  });

  it("does not expose arbitrary files beside the allowlisted UI assets", async () => {
    const response = await createApp({ uiDirectory }).request("/STYLE.md");
    expect(response.status).toBe(404);
  });

  it("sets browser hardening headers with the exact inline bootstrap hash", async () => {
    const response = await createApp({ uiDirectory }).request("/");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain(
      "script-src 'self' 'sha256-2diVaBSzqAaQhZQIbXvMNMpnho9uIiBBhH/CNIjvoj0='",
    );
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("keeps the inline theme bootstrap before every stylesheet", async () => {
    for (const page of ["index.html", "status.html"]) {
      const html = await readFile(resolve(uiDirectory, page), "utf8");
      const theme = html.indexOf("localStorage.getItem('ui-theme')");
      const styles = html.indexOf("rel=\"stylesheet\"");
      expect(theme).toBeGreaterThan(0);
      expect(theme).toBeLessThan(styles);
      expect(html).not.toMatch(/<(?:script|link)[^>]+(?:src|href)=["']https?:/iu);
    }
  });

  it("offers an explicit status refresh without making it the primary action", async () => {
    const html = await readFile(resolve(uiDirectory, "status.html"), "utf8");
    expect(html).toContain('id="refresh-status"');
    expect(html).toContain('class="btn btn--ghost"');
  });

  it("uses only token colours and tokenized pixel dimensions in app CSS", async () => {
    const css = await readFile(resolve(uiDirectory, "app.css"), "utf8");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|(?:rgb|hsl|oklch)\(/iu);
    expect(css).not.toMatch(/\b\d+(?:\.\d+)?px\b/u);
    expect(css).not.toContain("box-shadow:");
    expect(css).toMatch(/\.status--ok\s*\{\s*color:\s*var\(--fg\)/u);
    expect(css).toMatch(/\.tx-link:hover\s*\{\s*color:\s*var\(--fg\)/u);
  });
});
