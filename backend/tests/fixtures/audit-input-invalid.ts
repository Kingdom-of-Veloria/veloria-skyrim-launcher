import { writeGameplayAudit } from "../../src/bridge/audit/write-gameplay-audit.js";

void writeGameplayAudit(null as never, {
  serverId: "01989c50-0000-7000-8000-000000000101",
  characterId: "01989c50-0000-7000-8000-000000000102",
  actionType: "bridge.observation.v1",
  aggregateType: "bridge-observation",
  aggregateId: "01989c50-0000-7000-8000-000000000102",
  beforeVersion: 0n,
  afterVersion: 1n,
  outcomeCode: "accepted",
  correlationId: "01989c50-0000-7000-8000-000000000103",
  password: "must-never-cross-the-audit-boundary",
}, {
  id: "01989c50-0000-7000-8000-000000000104",
  createdAt: new Date("2026-08-04T12:00:00.000Z"),
});
