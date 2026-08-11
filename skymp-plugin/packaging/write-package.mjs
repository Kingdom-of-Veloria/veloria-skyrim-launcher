import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPackageInMemory } from "./build-package.mjs";

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function digestFiles(files) {
  return createHash("sha256").update(Buffer.from(JSON.stringify(files))).digest("hex");
}

async function writeSelectedPackage({ outputDirectory, sourceDateEpoch, selection }) {
  if (typeof outputDirectory !== "string" || !isAbsolute(outputDirectory)) {
    throw new Error("package_output_invalid");
  }
  if (await pathExists(outputDirectory)) throw new Error("package_output_exists");
  const result = await buildPackageInMemory({ sourceDateEpoch });
  const accepts = selection === "client"
    ? (path) => path.startsWith("Data/")
    : selection === "server"
      ? (path) => path.startsWith("server/")
      : () => true;
  const artifacts = result.artifacts.filter((artifact) => accepts(artifact.path));
  const files = result.files.filter((entry) => accepts(entry.path));
  const packageSha256 = selection === "all" ? result.sha256 : digestFiles(files);
  const temporary = `${outputDirectory}.tmp-${randomBytes(8).toString("hex")}`;
  const timestamp = new Date(sourceDateEpoch * 1_000);
  try {
    await mkdir(dirname(outputDirectory), { recursive: true });
    await mkdir(temporary, { recursive: false });
    for (const artifact of artifacts) {
      const destination = join(temporary, ...artifact.path.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, artifact.contents, { flag: "wx" });
      await utimes(destination, timestamp, timestamp);
    }
    const inventory = `${JSON.stringify({
      schemaVersion: 1,
      profileId: "veloria-staff-alpha-base-v1",
      sourceDateEpoch,
      packageSha256,
      files,
    })}\n`;
    await writeFile(join(temporary, "package-inventory.json"), inventory, { encoding: "utf8", flag: "wx" });
    await utimes(join(temporary, "package-inventory.json"), timestamp, timestamp);
    await rename(temporary, outputDirectory);
    return Object.freeze({ outputDirectory, packageSha256, files: Object.freeze([...files]) });
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function writePackage(options) {
  return writeSelectedPackage({ ...options, selection: "all" });
}

export function writeClientPackage(options) {
  return writeSelectedPackage({ ...options, selection: "client" });
}

export function writeServerPackage(options) {
  return writeSelectedPackage({ ...options, selection: "server" });
}

function parseArguments(argv) {
  const outputIndex = argv.indexOf("--output");
  const epochIndex = argv.indexOf("--source-date-epoch");
  if (outputIndex < 0 || epochIndex < 0 || !argv[outputIndex + 1] || !/^\d+$/u.test(argv[epochIndex + 1] ?? "")) {
    throw new Error("package_arguments_invalid");
  }
  return {
    outputDirectory: resolve(argv[outputIndex + 1]),
    sourceDateEpoch: Number(argv[epochIndex + 1]),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await writePackage(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      status: "packaged",
      packageSha256: result.packageSha256,
      fileCount: result.files.length,
    })}\n`);
  } catch {
    process.stderr.write("package_failed\n");
    process.exitCode = 1;
  }
}
