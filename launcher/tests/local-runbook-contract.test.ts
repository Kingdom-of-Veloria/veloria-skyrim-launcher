import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFile(path, "utf8");

describe("Local Staff Test operator contract", () => {
  it("documents the exact local-only operator order and manual third-party boundary", async () => {
    const operations = await read("../ops/staff-alpha/README.md");
    const launcher = await read("README.md");
    const ordered = [
      "New-LocalStaffAlpha.ps1",
      "run-migrations.mjs",
      "Initialize-LocalCanary.ps1",
      "Set-LocalStaffCredentials.ps1",
      "New-LocalTestRelease.ps1",
      "Start-LocalArtifactServer.ps1",
      "Install Skyrim",
      "Select Skyrim",
      "Install Prerequisites",
      "Scan Installed Files",
      "Install / Verify Veloria Files",
      "Approve Game Link",
      "Invoke-AutomatedPlaytest.ps1",
      "docker compose --env-file .staff-alpha\\runtime.env -f ops\\staff-alpha\\compose.yaml stop redis mariadb",
    ];
    let cursor = -1;
    for (const item of ordered) {
      const next = operations.indexOf(item);
      expect(next, item).toBeGreaterThan(cursor);
      cursor = next;
    }
    expect(operations).toContain("Node `22.23.2`");
    expect(operations).toContain("pnpm `11.9.0`");
    expect(operations).toContain("Read-Host -AsSecureString");
    expect(operations).toContain("humanPlaytestComplete=false");
    expect(operations).toContain("Mod Organizer 2");
    expect(operations).toContain("direct or Vortex");
    expect(operations).toContain("GPL-3.0");
    expect(operations).toContain("FAILED — RETRY");
    expect(operations).toContain("preserves existing files");
    expect(operations).toContain("never runs `down -v`");
    expect(launcher).toContain("Nexus prerequisites are installed manually");
    expect(launcher).toContain("signed SkyMP client package");
    expect(launcher).toContain("Unsigned Local Staff Test installer");
  });

  it("audits the local label, original wallpaper, private-key absence, and forbidden payloads", async () => {
    const audit = await read("scripts/audit-installer.ps1");
    for (const term of [
      "LOCAL STAFF TEST",
      "3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288",
      "local-test-profile.json",
      "skse64_loader.exe",
      "Open Cities Skyrim.esp",
      ".7z",
      ".zip",
      "skymp5-client.js",
      "prerequisite_bundles",
      "cmd.exe",
      "powershell.exe",
      "auth-data-no-load.js",
      "privateKeyRetained",
    ]) expect(audit).toContain(term);
  });

  it("provides an aggregate local release verifier with explicit non-production output", async () => {
    const verifier = await read("scripts/Test-LocalLauncherRelease.ps1");
    expect(verifier).toContain("trustedProductionRelease = $false");
    expect(verifier).toContain("humanPlaytestComplete = $false");
    expect(verifier).toContain("wallpaperSha256");
    expect(verifier).toContain("privateKeyRetained = $false");
    expect(verifier).toContain("installerSha256");
    expect(verifier).not.toContain("Write-Host $env:");
  });

  it("documents supervised start, adoption, recovery, and rollback without secrets", async () => {
    const playtest = await read("../docs/local-world-playtest.md");
    for (const term of [
      "Start Local World",
      "Retry",
      "Stop Local World",
      "StaffAlice",
      "StaffBob",
      "Remember securely",
      "automatic read-only verification",
      "adopts",
      "preserves MariaDB and Redis volumes",
      "previous installer",
      "Play relocks",
    ]) expect(playtest).toContain(term);
    expect(playtest).not.toContain("password=");
    expect(playtest).not.toContain("C:\\Users\\");
  });
});
