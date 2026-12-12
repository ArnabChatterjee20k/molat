// Who may do what: roles on workspaces, folders and documents, for people, groups and agents.
import type { Actor } from "@molat/engine";

/** A role on a workspace, folder or document, from most to least power. */
export type Role = "owner" | "editor" | "suggester" | "commenter" | "viewer";

/** Something a principal asks to do to a resource. `manage` covers sharing, roles and deletion. */
export type Action = "read" | "comment" | "suggest" | "edit" | "manage";

const ROLE_RANK: Readonly<Record<Role, number>> = { viewer: 0, commenter: 1, suggester: 2, editor: 3, owner: 4 };

const LEAST_ROLE_FOR: Readonly<Record<Action, Role>> = {
  read: "viewer",
  comment: "commenter",
  suggest: "suggester",
  edit: "editor",
  manage: "owner",
};

/** The role an agent gets on resources in its scope when nobody granted it one. */
export const AGENT_DEFAULT_ROLE: Role = "suggester";

/** The highest role an agent can hold: agents never manage sharing or delete. */
export const AGENT_HIGHEST_ROLE: Role = "editor";

export interface UserPrincipal {
  readonly kind: "user";
  readonly id: string;
  readonly workspaceId: string;
  readonly groupIds: readonly string[];
}

/** Limits on how much an agent may do. Missing fields mean no limit. */
export interface AgentBudget {
  readonly requestsPerMinute?: number;
  readonly tokens?: number;
}

/** What an agent has used so far, measured by the caller. */
export interface AgentUsage {
  readonly requestsThisMinute: number;
  readonly tokensUsed: number;
}

/** Where an agent may act. Missing means the whole workspace. */
export interface AgentScope {
  readonly documentIds?: readonly string[];
  readonly folderIds?: readonly string[];
}

/** An agent acting for a person (its owner) inside one workspace. */
export interface AgentPrincipal {
  readonly kind: "agent";
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly scope?: AgentScope;
  /** Epoch milliseconds after which the agent may do nothing. */
  readonly expiresAt?: number;
  readonly budget?: AgentBudget;
}

export type Principal = UserPrincipal | AgentPrincipal;

/** A workspace, folder or document. `folderIds` lists the folders it sits in, outermost first. */
export interface Resource {
  readonly kind: "workspace" | "folder" | "document";
  readonly id: string;
  readonly workspaceId: string;
  readonly folderIds: readonly string[];
}

/** A role given to a user, group or agent on one workspace, folder or document, inherited downwards. */
export interface RoleGrant {
  readonly subject: { readonly kind: "user" | "group" | "agent"; readonly id: string };
  readonly resource: { readonly kind: Resource["kind"]; readonly id: string };
  readonly role: Role;
}

export interface AccessContext {
  /** Grants in the resource's workspace. Grants elsewhere are ignored. */
  readonly grants: readonly RoleGrant[];
  /** Epoch milliseconds. */
  readonly now: number;
  /** The agent's owner. Required when the principal is an agent. */
  readonly owner?: UserPrincipal;
  /** Required when the principal is an agent with a budget. */
  readonly usage?: AgentUsage;
}

export type DecisionReason =
  | "granted"
  | "no-role"
  | "role-too-low"
  | "other-workspace"
  | "agent-expired"
  | "outside-agent-scope"
  | "agent-owner-unknown"
  | "agent-usage-unknown"
  | "request-budget-spent"
  | "token-budget-spent";

export interface Decision {
  readonly isAllowed: boolean;
  readonly reason: DecisionReason;
  /** The principal's effective role on the resource, when it has one. */
  readonly role?: Role;
  readonly message: string;
}

/** Decides whether `principal` may do `action` on `resource`. Pure: everything it needs is in its arguments. */
export function can(principal: Principal, action: Action, resource: Resource, context: AccessContext): Decision {
  if (principal.workspaceId !== resource.workspaceId) {
    return deny("other-workspace", `${principal.kind} ${principal.id} belongs to another workspace`);
  }
  const role = principal.kind === "user" ? userRole(principal, resource, context.grants) : agentRole(principal, resource, context);
  if (typeof role === "object") return role;
  if (role === undefined) return deny("no-role", `${principal.kind} ${principal.id} has no role on ${resource.kind} ${resource.id}`);
  const needed = LEAST_ROLE_FOR[action];
  if (ROLE_RANK[role] < ROLE_RANK[needed]) {
    return { isAllowed: false, reason: "role-too-low", role, message: `${action} needs ${needed}, ${principal.kind} ${principal.id} is ${role}` };
  }
  return { isAllowed: true, reason: "granted", role, message: `${principal.kind} ${principal.id} is ${role}` };
}

/** The engine actor that records changes made by `principal`, for history, provenance and the audit log. */
export function actorOf(principal: Principal, run?: { readonly model?: string; readonly runId?: string }): Actor {
  if (principal.kind === "user") return { kind: "user", id: principal.id };
  return { kind: "agent", id: principal.id, ...(run?.model ? { model: run.model } : {}), ...(run?.runId ? { runId: run.runId } : {}) };
}

function userRole(user: UserPrincipal, resource: Resource, grants: readonly RoleGrant[]): Role | undefined {
  return highestGrantedRole(resource, grants, (subject) =>
    (subject.kind === "user" && subject.id === user.id) || (subject.kind === "group" && user.groupIds.includes(subject.id)),
  );
}

function agentRole(agent: AgentPrincipal, resource: Resource, context: AccessContext): Role | Decision | undefined {
  if (agent.expiresAt !== undefined && context.now >= agent.expiresAt) {
    return deny("agent-expired", `agent ${agent.id} expired`);
  }
  if (!isInScope(agent.scope, resource)) {
    return deny("outside-agent-scope", `${resource.kind} ${resource.id} is outside agent ${agent.id}'s scope`);
  }
  const { owner, usage, grants } = context;
  if (!owner || owner.id !== agent.ownerId || owner.workspaceId !== agent.workspaceId) {
    return deny("agent-owner-unknown", `the owner of agent ${agent.id} was not given`);
  }
  if (agent.budget) {
    if (!usage) return deny("agent-usage-unknown", `agent ${agent.id} has a budget but its usage was not given`);
    const { requestsPerMinute, tokens } = agent.budget;
    if (requestsPerMinute !== undefined && usage.requestsThisMinute >= requestsPerMinute) {
      return deny("request-budget-spent", `agent ${agent.id} used its ${requestsPerMinute} requests this minute`);
    }
    if (tokens !== undefined && usage.tokensUsed >= tokens) {
      return deny("token-budget-spent", `agent ${agent.id} used its ${tokens} tokens`);
    }
  }
  const granted = highestGrantedRole(resource, grants, (subject) => subject.kind === "agent" && subject.id === agent.id);
  const ownRole = lower(granted ?? AGENT_DEFAULT_ROLE, AGENT_HIGHEST_ROLE);
  const ownerRole = userRole(owner, resource, grants);
  return ownerRole === undefined ? undefined : lower(ownRole, ownerRole);
}

function highestGrantedRole(
  resource: Resource,
  grants: readonly RoleGrant[],
  isSubject: (subject: RoleGrant["subject"]) => boolean,
): Role | undefined {
  let best: Role | undefined;
  for (const grant of grants) {
    if (!appliesTo(grant.resource, resource) || !isSubject(grant.subject)) continue;
    if (best === undefined || ROLE_RANK[grant.role] > ROLE_RANK[best]) best = grant.role;
  }
  return best;
}

function appliesTo(target: RoleGrant["resource"], resource: Resource): boolean {
  if (target.kind === resource.kind && target.id === resource.id) return true;
  if (target.kind === "workspace") return target.id === resource.workspaceId;
  if (target.kind === "folder") return resource.folderIds.includes(target.id);
  return false;
}

function isInScope(scope: AgentScope | undefined, resource: Resource): boolean {
  if (!scope) return true;
  if (resource.kind === "document" && scope.documentIds?.includes(resource.id)) return true;
  const folders = resource.kind === "folder" ? [...resource.folderIds, resource.id] : resource.folderIds;
  return folders.some((id) => scope.folderIds?.includes(id) ?? false);
}

function lower(a: Role, b: Role): Role {
  return ROLE_RANK[a] <= ROLE_RANK[b] ? a : b;
}

function deny(reason: DecisionReason, message: string): Decision {
  return { isAllowed: false, reason, message };
}
