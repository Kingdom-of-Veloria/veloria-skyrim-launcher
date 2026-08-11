import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

it("bounds center scrolling without making the desktop shell scroll", async () => {
  const css = new TextDecoder().decode(await readFile("src/styles.css"));

  expect(css).toMatch(/\.center-workspace[^}]*max-height:/s);
  expect(css).toMatch(/\.center-scroll-region[^}]*overflow-y:\s*auto/s);
  expect(css).toMatch(/body[^}]*overflow:\s*hidden/s);
});
