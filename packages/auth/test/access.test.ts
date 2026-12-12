import { describe, expect, it } from "vitest";
import { actorOf, can, type AccessContext, type Action, type AgentPrincipal, type DecisionReason, type Resource, type Role, type RoleGrant, type UserPrincipal } from "../src/index.ts";

const NOW = Date.UTC(2026, 11, 12);

const workspace: Resource = { kind: "workspace", id: "w1", workspaceId: "w1", folderIds: [] };
const specs: Resource = { kind: "folder", id: "specs", workspaceId: "w1", folderIds: [] };
const draft: Resource = { kind: "document", id: "draft", workspaceId: "w1", folderIds: ["specs"] };
const memo: Resource = { kind: "document", id: "memo", workspaceId: "w1", folderIds: [] };
const elsewhere: Resource = { kind: "document", id: "other", workspaceId: "w2", folderIds: [] };

const ana: UserPrincipal = { kind: "user", id: "ana", workspaceId: "w1", groupIds: ["writers"] };
const ben: UserPrincipal = { kind: "user", id: "ben", workspaceId: "w1", groupIds: [] };
const cy: UserPrincipal = { kind: "user", id: "cy", workspaceId: "w1", groupIds: [] };
const dee: UserPrincipal = { kind: "user", id: "dee", workspaceId: "w1", groupIds: [] };

const grants: RoleGrant[] = [
  { subject: { kind: "user", id: "ben" }, resource: { kind: "workspace", id: "w1" }, role: "owner" },
  { subject: { kind: "group", id: "writers" }, resource: { kind: "folder", id: "specs" }, role: "editor" },
  { subject: { kind: "user", id: "ana" }, resource: { kind: "document", id: "memo" }, role: "commenter" },
  { subject: { kind: "user", id: "cy" }, resource: { kind: "workspace", id: "w1" }, role: "viewer" },
  { subject: { kind: "user", id: "cy" }, resource: { kind: "document", id: "draft" }, role: "suggester" },
  { subject: { kind: "agent", id: "promoted" }, resource: { kind: "document", id: "draft" }, role: "owner" },
  { subject: { kind: "agent", id: "reader" }, resource: { kind: "workspace", id: "w1" }, role: "viewer" },
];

function agent(id: string, ownerId: string, more: Partial<AgentPrincipal> = {}): AgentPrincipal {
  return { kind: "agent", id, workspaceId: "w1", ownerId, ...more };
}
const ownerOf: Record<string, UserPrincipal> = { ana, ben, cy, dee };

type Row = [label: string, principal: UserPrincipal | AgentPrincipal, action: Action, resource: Resource, isAllowed: boolean, reason: DecisionReason, role?: Role, extra?: Partial<AccessContext>];

const rows: Row[] = [
  // people: direct, inherited from workspace and folder, through a group
  ["owner of the workspace manages a nested document", ben, "manage", draft, true, "granted", "owner"],
  ["group editor on a folder edits a document inside it", ana, "edit", draft, true, "granted", "editor"],
  ["group editor on a folder edits the folder", ana, "edit", specs, true, "granted", "editor"],
  ["group editor cannot manage", ana, "manage", draft, false, "role-too-low", "editor"],
  ["commenter comments", ana, "comment", memo, true, "granted", "commenter"],
  ["commenter cannot suggest", ana, "suggest", memo, false, "role-too-low", "commenter"],
  ["commenter reads", ana, "read", memo, true, "granted", "commenter"],
  ["no grant on the workspace itself", ana, "read", workspace, false, "no-role"],
  ["the highest of inherited and direct roles wins", cy, "suggest", draft, true, "granted", "suggester"],
  ["viewer from the workspace reads elsewhere", cy, "read", memo, true, "granted", "viewer"],
  ["viewer cannot comment", cy, "comment", memo, false, "role-too-low", "viewer"],
  ["nobody granted anything", dee, "read", memo, false, "no-role"],
  ["another workspace", ben, "read", elsewhere, false, "other-workspace"],

  // agents: default suggester, capped by their owner and at editor
  ["agent of an owner defaults to suggester", agent("a1", "ben"), "suggest", memo, true, "granted", "suggester"],
  ["agent of an owner cannot edit by default", agent("a1", "ben"), "edit", memo, false, "role-too-low", "suggester"],
  ["agent granted owner is capped at editor", agent("promoted", "ben"), "edit", draft, true, "granted", "editor"],
  ["agent never manages", agent("promoted", "ben"), "manage", draft, false, "role-too-low", "editor"],
  ["agent is capped by its owner's role", agent("a2", "ana"), "suggest", memo, false, "role-too-low", "commenter"],
  ["agent granted less than the default keeps the grant", agent("reader", "ben"), "suggest", memo, false, "role-too-low", "viewer"],
  ["agent whose owner has no role has none", agent("a3", "dee"), "read", memo, false, "no-role"],
  ["agent in another workspace", agent("a1", "ben"), "read", elsewhere, false, "other-workspace"],

  // agents: scope, expiry, budgets, owner
  ["agent scoped to a document acts on it", agent("a4", "ben", { scope: { documentIds: ["memo"] } }), "suggest", memo, true, "granted", "suggester"],
  ["agent scoped to a document stays out of others", agent("a4", "ben", { scope: { documentIds: ["memo"] } }), "read", draft, false, "outside-agent-scope"],
  ["agent scoped to a folder acts inside it", agent("a5", "ben", { scope: { folderIds: ["specs"] } }), "suggest", draft, true, "granted", "suggester"],
  ["agent scoped to a folder acts on the folder", agent("a5", "ben", { scope: { folderIds: ["specs"] } }), "read", specs, true, "granted", "suggester"],
  ["agent scoped to a folder stays out of the workspace", agent("a5", "ben", { scope: { folderIds: ["specs"] } }), "read", workspace, false, "outside-agent-scope"],
  ["agent before expiry", agent("a6", "ben", { expiresAt: NOW + 1 }), "read", memo, true, "granted", "suggester"],
  ["agent at expiry", agent("a6", "ben", { expiresAt: NOW }), "read", memo, false, "agent-expired"],
  ["agent within budget", agent("a7", "ben", { budget: { requestsPerMinute: 10, tokens: 1000 } }), "suggest", memo, true, "granted", "suggester", { usage: { requestsThisMinute: 9, tokensUsed: 999 } }],
  ["agent out of requests", agent("a7", "ben", { budget: { requestsPerMinute: 10 } }), "read", memo, false, "request-budget-spent", undefined, { usage: { requestsThisMinute: 10, tokensUsed: 0 } }],
  ["agent out of tokens", agent("a7", "ben", { budget: { tokens: 1000 } }), "read", memo, false, "token-budget-spent", undefined, { usage: { requestsThisMinute: 0, tokensUsed: 1000 } }],
  ["agent with a budget and no usage given", agent("a7", "ben", { budget: { tokens: 1000 } }), "read", memo, false, "agent-usage-unknown", undefined, { usage: undefined }],
  ["agent whose owner was not given", agent("a1", "ben"), "read", memo, false, "agent-owner-unknown", undefined, { owner: undefined }],
  ["agent given the wrong owner", agent("a1", "ben"), "read", memo, false, "agent-owner-unknown", undefined, { owner: ana }],
];

describe("can", () => {
  it.each(rows)("%s", (_label, principal, action, resource, isAllowed, reason, role, extra) => {
    const context: AccessContext = {
      grants,
      now: NOW,
      ...(principal.kind === "agent" ? { owner: ownerOf[principal.ownerId] } : {}),
      ...extra,
    };
    const decision = can(principal, action, resource, context);
    expect({ isAllowed: decision.isAllowed, reason: decision.reason, role: decision.role }).toEqual({ isAllowed, reason, role });
    expect(decision.message).not.toBe("");
  });

  it("decides 100k checks well under a second", () => {
    const a = agent("a5", "ben", { scope: { folderIds: ["specs"] } });
    const started = performance.now();
    for (let i = 0; i < 100_000; i++) can(a, "suggest", draft, { grants, now: NOW, owner: ben });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("actorOf", () => {
  it("records the model and run of an agent", () => {
    expect(actorOf(agent("a1", "ben"), { model: "claude-x", runId: "r1" })).toEqual({ kind: "agent", id: "a1", model: "claude-x", runId: "r1" });
    expect(actorOf(ana)).toEqual({ kind: "user", id: "ana" });
  });
});
