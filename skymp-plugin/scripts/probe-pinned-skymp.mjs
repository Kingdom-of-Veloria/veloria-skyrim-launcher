import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED_SKYMP_REVISION = "d85f18d808f877401c4e20484d2c2f6f73cf9caa";
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  process.stderr.write(`SkyMP SDK probe failed: ${message}\n`);
  process.exitCode = 1;
}

function requirePattern(source, pattern, label) {
  if (!pattern.test(source)) {
    throw new Error(`missing_or_changed_${label}`);
  }
}

function sourceFiles(root) {
  const files = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.[cm]?[jt]sx?$/.test(entry)) files.push(path);
  }
  return files;
}

export function probePinnedSkyMp(sourceDirectory) {
  if (!sourceDirectory) throw new Error("SKYMP_SOURCE_DIR_required");
  const sourceRoot = resolve(sourceDirectory);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: sourceRoot,
    encoding: "utf8",
    windowsHide: true,
  }).trim().toLowerCase();
  if (revision !== PINNED_SKYMP_REVISION) throw new Error("wrong_skymp_revision");

  const scampDeclaration = readFileSync(join(sourceRoot, "skymp5-server", "ts", "scampNative.ts"), "utf8");
  const required = [
    [/on\(event:\s*"connect",\s*handler:\s*\(userId:\s*number\)\s*=>\s*void\):\s*void;/, "connect_hook"],
    [/on\(event:\s*"disconnect",\s*handler:\s*\(userId:\s*number\)\s*=>\s*void\):\s*void;/, "disconnect_hook"],
    [/event:\s*"customPacket"[\s\S]*?handler:\s*\(userId:\s*number,\s*content:\s*string\)\s*=>\s*void[\s\S]*?\):\s*void;/, "custom_packet_hook"],
    [/getUserGuid\(userId:\s*number\):\s*string;/, "get_user_guid"],
    [/isConnected\(userId:\s*number\):\s*boolean;/, "is_connected"],
    [/getUserActor\(userId:\s*number\):\s*number;/, "get_user_actor"],
    [/getActorPos\(actorId:\s*number\):\s*number\[\];/, "get_actor_pos"],
    [/getActorCellOrWorld\(actorId:\s*number\):\s*number;/, "get_actor_cell_or_world"],
    [/sendCustomPacket\(userId:\s*number,\s*jsonContent:\s*string\):\s*void;/, "send_custom_packet"],
    [/kick\(userId:\s*number\):\s*void;/, "kick"],
  ];
  for (const [pattern, label] of required) requirePattern(scampDeclaration, pattern, label);

  const upstreamLogin = readFileSync(join(sourceRoot, "skymp5-server", "ts", "systems", "login.ts"), "utf8");
  requirePattern(upstreamLogin, /loginWithSkympIo/, "legacy_login_marker");
  requirePattern(upstreamLogin, /gameData\s*&&\s*gameData\.session/, "legacy_session_marker");

  const pluginSource = sourceFiles(join(pluginRoot, "src"))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  if (/loginWithSkympIo|gameData\.session/.test(pluginSource)) {
    throw new Error("forbidden_skymp_login_import");
  }

  const platformDeclaration = readFileSync(
    join(pluginRoot, "node_modules", "@skyrim-platform", "skyrim-platform", "index.d.ts"),
    "utf8",
  );
  requirePattern(platformDeclaration, /interface\s+Win32\s*\{[\s\S]*?loadUrl\(url:\s*string\):\s*void/, "win32_load_url");

  return Object.freeze({ revision, legacyLoginForbidden: true, win32LoadUrl: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = probePinnedSkyMp(process.env.SKYMP_SOURCE_DIR);
    process.stdout.write(`SkyMP SDK probe passed at ${result.revision}\n`);
  } catch (error) {
    fail(error instanceof Error ? error.message : "unknown_error");
  }
}
