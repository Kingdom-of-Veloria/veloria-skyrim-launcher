import { resolve } from "node:path";
import { writeClientPackage } from "./write-package.mjs";

const outputIndex = process.argv.indexOf("--output");
const epochIndex = process.argv.indexOf("--source-date-epoch");
try {
  if (outputIndex < 0 || epochIndex < 0 || !process.argv[outputIndex + 1] || !/^\d+$/u.test(process.argv[epochIndex + 1] ?? "")) {
    throw new Error("package_arguments_invalid");
  }
  const result = await writeClientPackage({
    outputDirectory: resolve(process.argv[outputIndex + 1]),
    sourceDateEpoch: Number(process.argv[epochIndex + 1]),
  });
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, status: "packaged", fileCount: result.files.length })}\n`);
} catch {
  process.stderr.write("client_package_failed\n");
  process.exitCode = 1;
}
