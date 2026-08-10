import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const runbookUrl = new URL("../../docs/closed-alpha-rollout.md", import.meta.url);

describe("closed-alpha rollout and rollback runbook contract", () => {
  it("requires every manual approval stage and a bounded staff-only cohort", async () => {
    const runbook = await readFile(runbookUrl, "utf8");
    for (const obligation of [
      /isolated restore rehearsal/iu,
      /migration evidence/iu,
      /preflight evidence/iu,
      /disabled canary/iu,
      /manual enable approval/iu,
      /staff-only cohort/iu,
      /cohort bound/iu,
      /observation window/iu,
      /rollback approval/iu,
      /post-rollback reconciliation/iu,
      /incident evidence/iu,
    ]) expect(runbook).toMatch(obligation);
  });

  it("contains executable placeholders, stop conditions, rollback commands, and evidence capture", async () => {
    const runbook = await readFile(runbookUrl, "utf8");
    expect(runbook).toMatch(/<ISOLATED_DATABASE_URL>/u);
    expect(runbook).toMatch(/pnpm run preflight:closed-alpha/u);
    expect(runbook).toMatch(/GET .*\/readyz/iu);
    for (const stop of [
      /503.*unavailable/iu,
      /quarantined outbox/iu,
      /unfinished durable/iu,
      /conservation/iu,
      /snapshot.*cap/iu,
      /authentication.*failure/iu,
    ]) expect(runbook).toMatch(stop);
    expect(runbook).toMatch(/UPDATE skymp_servers\s+SET status = 'disabled'/isu);
    expect(runbook).toMatch(/UPDATE bridge_channel_credentials\s+SET revoked_at = UTC_TIMESTAMP\(6\)/isu);
    expect(runbook).toMatch(/sha256/iu);
    expect(runbook).toMatch(/UTC/iu);
  });

  it("states the non-approval and adapter limits and forbids secrets or automation", async () => {
    const runbook = await readFile(runbookUrl, "utf8");
    expect(runbook).toMatch(/passing preflight is not deployment approval/iu);
    expect(runbook).toMatch(/packaged reference adapter.*supervised two-player staging gate/iu);
    expect(runbook).toMatch(/contiguous from `001` through `025`/iu);
    expect(runbook).toMatch(/025_skymp_admission_challenges\.sql/iu);
    expect(runbook).toMatch(/migration `026` must not exist/iu);
    expect(runbook).toMatch(/never.*(?:password|token|credential|connection string).*evidence/isu);
    expect(runbook).toMatch(/no automatic.*(?:rollout|repair|provision|rollback)/isu);
    expect(runbook).not.toMatch(/BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/u);
    expect(runbook).not.toMatch(/mysql:\/\/[^:<\s]+:[^@<\s]+@/u);
  });
});
