// Who a commit is by, and what it says: the actor becomes the author, agent edits add trailers.
import type { Actor } from "@molat/engine";

const maxValueLength = 200;

/** One line of plain text: control characters become spaces, the ends are trimmed, and it is cut at 200 characters. */
export function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxValueLength);
}

export interface CommitAuthor {
  readonly name: string;
  readonly email: string;
}

function withoutAddressCharacters(value: string): string {
  return singleLine(value.replace(/[<>]/g, ""));
}

/**
 * The commit author for an actor: the actor's id as the name, and an address on a domain that can't receive mail
 * (`@users.molat.invalid`, `@agents.molat.invalid`, `@system.molat.invalid`), unless the host gives a real one.
 */
export function authorOf(actor: Actor, emailOf?: (actor: Actor) => string | undefined): CommitAuthor {
  const name = withoutAddressCharacters(actor.id) || actor.kind;
  const given = emailOf?.(actor);
  const host = actor.kind === "user" ? "users" : actor.kind === "agent" ? "agents" : "system";
  const local = actor.id.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || actor.kind;
  const email = given !== undefined && given !== "" ? withoutAddressCharacters(given) : `${local}@${host}.molat.invalid`;
  return { name, email };
}

/** The trailer block: `Molat-Actor: kind:id`, and for an agent `Model:` and `Run-Id:` when it has them. */
export function trailersOf(actor: Actor): string {
  const lines = [`Molat-Actor: ${actor.kind}:${singleLine(actor.id)}`];
  if (actor.kind === "agent") {
    const model = actor.model === undefined ? "" : singleLine(actor.model);
    const runId = actor.runId === undefined ? "" : singleLine(actor.runId);
    if (model) lines.push(`Model: ${model}`);
    if (runId) lines.push(`Run-Id: ${runId}`);
  }
  return lines.join("\n");
}

/** The actor a commit's trailers name, or undefined for a commit not made through this store. */
export function actorFromMessage(message: string): Actor | undefined {
  const paragraphs = message.trim().split(/\n[ \t]*\n/);
  const trailers = paragraphs[paragraphs.length - 1] ?? "";
  const values = new Map<string, string>();
  for (const line of trailers.split("\n")) {
    const match = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*?)\s*$/.exec(line);
    if (match && !values.has(match[1]!)) values.set(match[1]!, match[2]!);
  }
  const named = values.get("Molat-Actor");
  if (named === undefined) return undefined;
  const colon = named.indexOf(":");
  const kind = named.slice(0, colon);
  if (colon < 1 || (kind !== "user" && kind !== "agent" && kind !== "system")) return undefined;
  const model = values.get("Model");
  const runId = values.get("Run-Id");
  return {
    kind,
    id: named.slice(colon + 1),
    ...(kind === "agent" && model !== undefined ? { model } : {}),
    ...(kind === "agent" && runId !== undefined ? { runId } : {}),
  };
}
