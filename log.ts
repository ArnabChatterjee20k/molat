/** Writes one JSON line per event to stdout (info) or stderr (warn, error). */
export function logEvent(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields, ...errorFields(fields.error) });
  if (level === "info") process.stdout.write(line + "\n");
  else process.stderr.write(line + "\n");
}

function errorFields(error: unknown): Record<string, unknown> {
  return error instanceof Error ? { error: error.message } : {};
}
