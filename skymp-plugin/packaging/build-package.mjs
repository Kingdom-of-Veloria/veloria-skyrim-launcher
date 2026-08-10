import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function digest(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

async function bundle(entryPoint, platform, external) {
  const result = await build({
    entryPoints: [resolve(packageRoot, entryPoint)],
    bundle: true,
    write: false,
    platform,
    format: "esm",
    target: "es2024",
    external,
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
    treeShaking: true,
    logLevel: "silent",
  });
  if (result.outputFiles.length !== 1) throw new Error("package_bundle_invalid");
  return result.outputFiles[0].contents;
}

export async function buildPackageInMemory({ sourceDateEpoch } = {}) {
  if (!Number.isSafeInteger(sourceDateEpoch) || sourceDateEpoch < 0) {
    throw new Error("source_date_epoch_invalid");
  }
  const clientJavaScript = await bundle(
    "src/VeloriaBridge.ts",
    "neutral",
    ["@skyrim-platform/skyrim-platform"],
  );
  const serverJavaScript = await bundle(
    "src/server/index.ts",
    "node",
    ["@kingdoms-of-veloria/account-api", "@kingdoms-of-veloria/account-api/*", "ws"],
  );
  const settings = await readFile(resolve(packageRoot, "packaging/VeloriaBridge-settings.txt"));
  const entries = [
    ["Data/Platform/Plugins/VeloriaBridge-settings.txt", settings],
    ["Data/Platform/Plugins/VeloriaBridge.js", clientJavaScript],
    ["server/VeloriaBridgeServer.js", serverJavaScript],
  ].sort(([left], [right]) => left.localeCompare(right));
  const files = entries.map(([path, contents]) => Object.freeze({
    path,
    sha256: digest(contents),
    size: contents.byteLength,
    sourceDateEpoch,
  }));
  return Object.freeze({
    clientFiles: Object.freeze(files.filter((entry) => entry.path.startsWith("Data/")).map((entry) => entry.path)),
    serverFiles: Object.freeze(files.filter((entry) => entry.path.startsWith("server/")).map((entry) => entry.path)),
    clientText: new TextDecoder().decode(clientJavaScript),
    artifacts: Object.freeze(entries.map(([path, contents]) => Object.freeze({ path, contents }))),
    files: Object.freeze(files),
    sha256: digest(Buffer.from(JSON.stringify(files))),
  });
}
