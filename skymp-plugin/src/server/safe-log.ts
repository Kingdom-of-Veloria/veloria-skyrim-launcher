const allowedFields = [
  "correlationId",
  "connectionId",
  "bindingId",
  "characterId",
  "state",
  "reasonCode",
  "streamId",
  "sequence",
  "durationMs",
] as const;

type AllowedField = (typeof allowedFields)[number];
export type SafeLogFields = Partial<Record<AllowedField, unknown>> & Record<string, unknown>;

export interface SafeLogger {
  info(event: string, fields?: SafeLogFields): void;
  warn(event: string, fields?: SafeLogFields): void;
  error(event: string, fields?: SafeLogFields): void;
}

function safeFields(fields: SafeLogFields | undefined): Record<string, string | number> {
  const output: Record<string, string | number> = {};
  if (!fields) return output;
  for (const name of allowedFields) {
    const value = fields[name];
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      output[name] = value;
    }
  }
  return output;
}

export function createSafeLogger(writeLine: (line: string) => void): SafeLogger {
  const write = (level: "info" | "warn" | "error", event: string, fields?: SafeLogFields): void => {
    writeLine(JSON.stringify({ level, event, ...safeFields(fields) }));
  };
  return Object.freeze({
    info: (event: string, fields?: SafeLogFields) => write("info", event, fields),
    warn: (event: string, fields?: SafeLogFields) => write("warn", event, fields),
    error: (event: string, fields?: SafeLogFields) => write("error", event, fields),
  });
}
