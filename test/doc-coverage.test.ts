import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Convert a markdown heading to a GitHub-style anchor slug. */
function toAnchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Staleness guard for docs/api.md:
 *  - Ensures docs/api.md points callers to contracts/openapi.json and
 *    contracts/schemas/ as the single source of truth (endpoint-level
 *    bidirectional coverage is enforced by test/openapi-coverage.test.ts).
 *  - Ensures every h2/h3 heading in docs/api.md is linked in its Table of Contents
 *    and key cross-doc anchors remain intact.
 */

const ROOT = join(import.meta.dirname, "..");

describe("api.md contract pointers & cross-doc anchors", () => {
  const apiDoc = readFileSync(join(ROOT, "docs/api.md"), "utf-8");

  it("points to contracts/openapi.json and contracts/schemas/ as the single source of truth", () => {
    assert.ok(apiDoc.includes("contracts/openapi.json"));
    assert.ok(apiDoc.includes("contracts/schemas/"));
    assert.ok(apiDoc.includes("npm run codegen"));
  });

  it("preserves all section anchors linked from other docs", () => {
    const anchors = new Set(
      [...apiDoc.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => toAnchor(m[1])),
    );
    for (const required of [
      "timestamps",
      "hosts",
      "inbox",
      "push-notifications",
      "sse-event-reference",
    ]) {
      assert.ok(
        anchors.has(required),
        `Required cross-doc anchor "#${required}" missing from docs/api.md`,
      );
    }
  });
});

describe("api.md TOC coverage", () => {
  const apiDoc = readFileSync(join(ROOT, "docs/api.md"), "utf-8");
  const lines = apiDoc.split("\n");

  // Find TOC boundaries
  const tocStart = lines.findIndex((l) => /^## Table of Contents/.test(l));
  const tocEnd = lines.findIndex((l, i) => i > tocStart && /^---/.test(l));
  const tocSection = lines.slice(tocStart, tocEnd).join("\n");

  // Extract all TOC anchor links
  const tocAnchors = new Set(
    [...tocSection.matchAll(/\(#([^)]+)\)/g)].map((m) => m[1]),
  );

  // Extract all headings after TOC (## and deeper), skipping TOC itself
  const headings: { level: number; text: string; anchor: string }[] = [];
  for (let i = tocEnd + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{2,})\s+(.+)$/);
    if (m) {
      headings.push({ level: m[1].length, text: m[2], anchor: toAnchor(m[2]) });
    }
  }

  // Only check ## and ### headings (h2/h3)
  const sectionHeadings = headings.filter((h) => h.level <= 3);

  it("should find headings in the document", () => {
    assert.ok(
      sectionHeadings.length >= 10,
      `Expected ≥10 section headings, found ${sectionHeadings.length}`,
    );
  });

  for (const h of sectionHeadings) {
    it(`TOC should link to "${h.text}"`, () => {
      assert.ok(
        tocAnchors.has(h.anchor),
        `Heading "${h.text}" (anchor: #${h.anchor}) not found in Table of Contents. Update the TOC.`,
      );
    });
  }
});
