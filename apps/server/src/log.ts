/** Writes one JSON line per event: info to stdout, warn and error to stderr. */
export function logEvent(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
  const error = fields.error instanceof Error ? { error: fields.error.message } : {};
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields, ...error });
  if (level === "info") process.stdout.write(line + "\n");
  else process.stderr.write(line + "\n");
}
