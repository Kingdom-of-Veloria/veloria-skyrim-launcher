import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

it("bounds center scrolling without making the desktop shell scroll", async () => {
  const css = new TextDecoder().decode(await readFile("src/styles.css"));

  expect(css).toMatch(/\.center-workspace[^}]*max-height:/s);
  expect(css).toMatch(/\.center-scroll-region[^}]*overflow-y:\s*auto/s);
  expect(css).toMatch(/body[^}]*overflow:\s*hidden/s);
});

it("keeps plugin rows within the viewport and their text status visible at narrow widths", async () => {
  const css = new TextDecoder().decode(await readFile("src/styles.css"));

  expect(css).toMatch(/\.plugin-row\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden/s);
  expect(css).toMatch(/\.plugin-row-toggle\s*\{[^}]*width:\s*100%[^}]*min-width:\s*0/s);
  expect(css).toMatch(
    /\.plugin-row-toggle\s*\{[^}]*grid-template-columns:\s*minmax\(0,1fr\)\s+auto\s+\d+(?:\.\d+)?em/s,
  );
  expect(css).toMatch(
    /@media\s*\(max-width:\s*560px\)[^{]*\{[\s\S]*?\.plugin-row-status\s*\{[^}]*display:\s*inline/s,
  );
});

it("keeps the expanded Local World services bounded and independently scrollable", async () => {
  const css = new TextDecoder().decode(await readFile("src/styles.css"));

  expect(css).toContain(".local-world-services");
  expect(css).toMatch(/\.local-world-services\s*\{[^}]*overflow-y:\s*auto/isu);
  expect(css).toMatch(/\.local-world-services\s*\{[^}]*max-height:/isu);
});
