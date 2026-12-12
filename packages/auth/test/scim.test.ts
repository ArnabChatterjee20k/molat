import { beforeEach, describe, expect, it } from "vitest";
import { createScimHandler, InMemoryAuditLog, InMemoryScimStore, type RequestHandler } from "../src/index.ts";

const BASE = "https://molat.example.test/scim/v2";
const TOKEN = "scim-test-token-0123456789abcdef0123";
const PATCH_OP = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

let scim: RequestHandler;
let audit: InMemoryAuditLog;

function call(method: string, path: string, body?: unknown, token = TOKEN): Promise<Response> {
  return scim(
    new Request(BASE + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json", "x-request-id": "req-1" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
}

async function json(response: Response): Promise<Record<string, any>> {
  expect(response.headers.get("content-type")).toBe("application/scim+json");
  return response.json() as Promise<Record<string, any>>;
}

async function createUser(userName: string, more: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const response = await call("POST", "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName, ...more });
  expect(response.status).toBe(201);
  return json(response);
}

async function auditActions(): Promise<string[]> {
  const out: string[] = [];
  for await (const event of audit.list()) out.push(`${event.action} ${event.beforeHash ? "b" : "-"}${event.afterHash ? "a" : "-"} ${event.requestId}`);
  return out;
}

beforeEach(() => {
  audit = new InMemoryAuditLog();
  scim = createScimHandler({ store: new InMemoryScimStore(audit), bearerToken: TOKEN, baseUrl: BASE, clock: () => new Date("2026-12-12T10:00:00Z") });
});

describe("SCIM authentication", () => {
  it("answers 401 with a SCIM error without a valid bearer token", async () => {
    for (const response of [await call("GET", "/Users", undefined, "wrong-token"), await scim(new Request(BASE + "/Users"))]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toMatch(/^Bearer/);
      expect(await json(response)).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "401" });
    }
  });

  it("refuses a short configured token", () => {
    expect(() => createScimHandler({ store: new InMemoryScimStore(), bearerToken: "short", baseUrl: BASE })).toThrow(/32 characters/);
  });
});

describe("SCIM /Users", () => {
  it("creates a user with id, meta and Location", async () => {
    const response = await call("POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "ana@example.test",
      externalId: "okta-1",
      name: { givenName: "Ana", familyName: "Silva" },
      emails: [{ value: "ana@example.test", type: "work", primary: true }],
    });
    expect(response.status).toBe(201);
    const user = await json(response);
    expect(user).toMatchObject({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "ana@example.test",
      externalId: "okta-1",
      active: true,
      name: { givenName: "Ana", familyName: "Silva" },
      meta: { resourceType: "User", created: "2026-12-12T10:00:00.000Z", location: `${BASE}/Users/${user["id"]}` },
    });
    expect(response.headers.get("location")).toBe(user["meta"].location);
  });

  it("refuses a second user with the same userName, ignoring case", async () => {
    await createUser("ana@example.test");
    const response = await call("POST", "/Users", { userName: "ANA@example.test" });
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ status: "409", scimType: "uniqueness" });
  });

  it("refuses a user without userName", async () => {
    const response = await call("POST", "/Users", { displayName: "Nobody" });
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ scimType: "invalidValue" });
  });

  it("gets a user, and answers 404 for an unknown id", async () => {
    const created = await createUser("ana@example.test");
    expect(await json(await call("GET", `/Users/${created["id"]}`))).toEqual(created);
    const missing = await call("GET", "/Users/nope");
    expect(missing.status).toBe(404);
    expect(await json(missing)).toMatchObject({ status: "404" });
  });

  it("lists users filtered by userName eq, case-insensitively", async () => {
    await createUser("ana@example.test");
    await createUser("ben@example.test");
    const page = await json(await call("GET", `/Users?filter=${encodeURIComponent('userName eq "BEN@example.test"')}`));
    expect(page).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"], totalResults: 1, startIndex: 1, itemsPerPage: 1 });
    expect(page["Resources"].map((u: { userName: string }) => u.userName)).toEqual(["ben@example.test"]);
    const none = await json(await call("GET", `/Users?filter=${encodeURIComponent('userName eq "cy@example.test"')}`));
    expect(none).toMatchObject({ totalResults: 0, Resources: [] });
  });

  it("pages with startIndex and count", async () => {
    for (const name of ["a", "b", "c"]) await createUser(`${name}@example.test`);
    const page = await json(await call("GET", "/Users?startIndex=2&count=1"));
    expect(page).toMatchObject({ totalResults: 3, startIndex: 2, itemsPerPage: 1 });
    expect(page["Resources"][0].userName).toBe("b@example.test");
  });

  it("refuses filters it does not support", async () => {
    for (const filter of ['displayName eq "Ana"', 'userName co "ana"', 'userName eq "a" and active eq true']) {
      const response = await call("GET", `/Users?filter=${encodeURIComponent(filter)}`);
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ scimType: "invalidFilter" });
    }
  });

  it("patches attributes with and without a path, as Okta and Microsoft Entra send them", async () => {
    const { id } = await createUser("ana@example.test", { name: { givenName: "Ana" } });
    const response = await call("PATCH", `/Users/${id}`, {
      schemas: [PATCH_OP],
      Operations: [
        { op: "replace", value: { active: false } },
        { op: "Replace", path: "displayName", value: "Ana S." },
        { op: "add", value: { "name.familyName": "Silva" } },
        { op: "replace", path: "active", value: "False" },
      ],
    });
    expect(response.status).toBe(200);
    const user = await json(response);
    expect(user).toMatchObject({ id, active: false, displayName: "Ana S.", name: { givenName: "Ana", familyName: "Silva" }, meta: { created: "2026-12-12T10:00:00.000Z" } });
    expect(await json(await call("GET", `/Users/${id}`))).toEqual(user);
  });

  it("updates emails by type, as Microsoft Entra sends them, and adds to the list with add", async () => {
    const { id } = await createUser("ana@example.test", { emails: [{ value: "ana@old.example.test", type: "work", primary: true }] });
    const patch = (Operations: unknown[]) => call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations });
    const emails = async (response: Response) => (await json(response))["emails"];

    expect(await emails(await patch([{ op: "Replace", path: 'emails[type eq "work"].value', value: "ana@example.test" }]))).toEqual([
      { value: "ana@example.test", type: "work", primary: true },
    ]);
    expect(await emails(await patch([{ op: "Add", path: 'emails[type eq "home"].value', value: "ana@home.example.test" }]))).toEqual([
      { value: "ana@example.test", type: "work", primary: true },
      { value: "ana@home.example.test", type: "home" },
    ]);
    expect(await emails(await patch([{ op: "add", path: "emails", value: [{ value: "ana@other.example.test", type: "other" }] }]))).toHaveLength(3);
    expect(await emails(await patch([{ op: "remove", path: 'emails[type eq "home"]' }]))).toEqual([
      { value: "ana@example.test", type: "work", primary: true },
      { value: "ana@other.example.test", type: "other" },
    ]);
  });

  it("refuses to remove active, so a deactivated user stays off", async () => {
    const { id } = await createUser("ana@example.test", { active: false });
    const response = await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "remove", path: "active" }] });
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ scimType: "mutability" });
    expect((await json(await call("GET", `/Users/${id}`)))["active"]).toBe(false);
  });

  it("reads attribute names in any case, as RFC 7643 section 2.1 requires", async () => {
    const { id } = await createUser("ana@example.test", { emails: [{ value: "ana@old.example.test", type: "work" }] });
    const user = await json(
      await call("PATCH", `/Users/${id}`, {
        schemas: [PATCH_OP],
        Operations: [
          { op: "replace", path: "Active", value: false },
          { op: "add", path: "name.GivenName", value: "Ana" },
          { op: "replace", path: 'EMAILS[TYPE eq "work"].VALUE', value: "ana@example.test" },
          { op: "replace", value: { DisplayName: "Ana S.", name: { FamilyName: "Silva" } } },
        ],
      }),
    );
    expect(user).toMatchObject({ active: false, displayName: "Ana S.", name: { givenName: "Ana", familyName: "Silva" }, emails: [{ value: "ana@example.test", type: "work" }] });
  });

  it("refuses an empty or whitespace-led path instead of ignoring it", async () => {
    const { id } = await createUser("ana@example.test", { active: false });
    const before = await json(await call("GET", `/Users/${id}`));
    for (const [operation, scimType] of [
      [{ op: "replace", path: "", value: { active: true } }, "invalidPath"],
      [{ op: "replace", path: " active", value: true }, "invalidPath"],
      [{ op: "add", path: "[type eq \"work\"]", value: true }, "invalidPath"],
      [{ op: "remove", path: "" }, "noTarget"],
      [{ op: "remove", path: " active" }, "noTarget"],
    ] as const) {
      const response = await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [operation] });
      expect(response.status, JSON.stringify(operation)).toBe(400);
      expect(await json(response)).toMatchObject({ scimType });
    }
    expect(await json(await call("GET", `/Users/${id}`))).toEqual(before);
  });

  it("removes emails by value", async () => {
    const { id } = await createUser("ana@example.test", { emails: [{ value: "ana@example.test" }, { value: "old@example.test" }] });
    const user = await json(await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "remove", path: 'emails[value eq "OLD@example.test"]' }] }));
    expect(user["emails"]).toEqual([{ value: "ana@example.test" }]);
  });

  it("keeps the name parts a no-path replace leaves out", async () => {
    const { id } = await createUser("ana@example.test", { name: { givenName: "Ana", familyName: "Souza" } });
    const user = await json(await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "replace", value: { name: { familyName: "Silva" } } }] }));
    expect(user["name"]).toEqual({ givenName: "Ana", familyName: "Silva" });
  });

  it("refuses unsupported path forms of attributes Molat keeps, changing nothing", async () => {
    const { id } = await createUser("ana@example.test", { emails: [{ value: "ana@example.test", type: "work" }] });
    const before = await json(await call("GET", `/Users/${id}`));
    for (const operation of [
      { op: "replace", path: "emails.value", value: "x@example.test" },
      { op: "replace", path: 'emails[primary eq "true"].value', value: "x@example.test" },
      { op: "replace", path: 'emails[value eq "ana@example.test"].type', value: "home" },
      { op: "replace", path: 'emails[type eq "work"].primary', value: true },
      { op: "replace", path: "name.middleName", value: "B" },
      { op: "replace", path: "active.value", value: false },
      { op: "replace", path: 'userName[value eq "x"]', value: "y" },
      { op: "replace", path: 'emails[type eq "work"', value: "x@example.test" },
      { op: "replace", path: 'emails[type eq "work" and primary eq true].value', value: "x@example.test" },
    ]) {
      const response = await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "replace", path: "active", value: false }, operation] });
      expect(response.status, operation.path).toBe(400);
      expect(await json(response)).toMatchObject({ scimType: "invalidPath" });
    }
    expect(await json(await call("GET", `/Users/${id}`))).toEqual(before);
  });

  it("removes an attribute by path", async () => {
    const { id } = await createUser("ana@example.test", { displayName: "Ana" });
    const user = await json(await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "remove", path: "displayName" }] }));
    expect(user["displayName"]).toBeUndefined();
  });

  it("deactivates a user from a Microsoft Entra batch that also sets attributes Molat does not keep", async () => {
    const { id } = await createUser("ana@example.test", { emails: [{ value: "ana@old.example.test", type: "work", primary: true }] });
    const response = await call("PATCH", `/Users/${id}`, {
      schemas: [PATCH_OP],
      Operations: [
        { op: "Replace", path: "title", value: "Engineer" },
        { op: "Replace", path: 'emails[type eq "work"].value', value: "ana@example.test" },
        { op: "Add", path: 'phoneNumbers[type eq "work"].value', value: "+1 555 0100" },
        { op: "Replace", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", value: "R&D" },
        { op: "Add", value: { "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { manager: { value: "u9" } } } },
        { op: "Replace", path: "urn:ietf:params:scim:schemas:core:2.0:User:displayName", value: "Ana S." },
        { op: "Replace", path: 'addresses[type eq "work" and primary eq true].formatted', value: "1 Main St" },
        { op: "Replace", path: "active", value: "False" },
      ],
    });
    expect(response.status).toBe(200);
    const user = await json(response);
    expect(user).toMatchObject({ active: false, displayName: "Ana S.", emails: [{ value: "ana@example.test", type: "work", primary: true }] });
    expect(Object.keys(user).sort()).toEqual(["active", "displayName", "emails", "id", "meta", "schemas", "userName"]);
  });

  it("refuses a patch that would leave the user invalid", async () => {
    const { id } = await createUser("ana@example.test");
    const cases = [
      { body: { schemas: [PATCH_OP], Operations: [{ op: "remove", path: "userName" }] }, scimType: "mutability" },
      { body: { schemas: [PATCH_OP], Operations: [{ op: "move", path: "active" }] }, scimType: "invalidValue" },
      { body: { Operations: [{ op: "replace", path: "active", value: false }] }, scimType: "invalidValue" },
    ];
    for (const { body, scimType } of cases) {
      const response = await call("PATCH", `/Users/${id}`, body);
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ scimType });
    }
    expect((await json(await call("GET", `/Users/${id}`)))["active"]).toBe(true);
  });

  it("refuses a patch to a userName another user has", async () => {
    await createUser("ana@example.test");
    const { id } = await createUser("ben@example.test");
    const response = await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "replace", path: "userName", value: "Ana@example.test" }] });
    expect(response.status).toBe(409);
  });

  it("deletes a user, then answers 404", async () => {
    const { id } = await createUser("ana@example.test");
    expect((await call("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await call("GET", `/Users/${id}`)).status).toBe(404);
    expect((await call("DELETE", `/Users/${id}`)).status).toBe(404);
  });

  it("answers 404 outside /Users and /Groups and 405 for unsupported methods", async () => {
    expect((await call("GET", "/Users/%E0")).status).toBe(404);
    expect((await call("GET", "/Schemas")).status).toBe(404);
    expect((await call("GET", "/Users/a/b")).status).toBe(404);
    expect((await call("PUT", "/Users/a", {})).status).toBe(405);
  });

  it("stores no change whose audit event could not be written", async () => {
    const failingAudit = { append: async () => Promise.reject(new Error("audit storage is down")), list: audit.list.bind(audit) };
    const store = new InMemoryScimStore(failingAudit);
    const handler = createScimHandler({ store, bearerToken: TOKEN, baseUrl: BASE });
    const request = (method: string, path: string, body?: unknown) =>
      handler(new Request(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}` }, ...(body ? { body: JSON.stringify(body) } : {}) }));

    await expect(request("POST", "/Users", { userName: "ana@example.test" })).rejects.toThrow("audit storage is down");
    expect((await store.users.list(undefined, { startIndex: 1, count: 10 })).total).toBe(0);
  });

  it("restores a user when the audit event for its update or deletion could not be written", async () => {
    const entries: unknown[] = [];
    let isAuditDown = false;
    const store = new InMemoryScimStore({
      append: async (entry) => {
        if (isAuditDown) throw new Error("audit storage is down");
        entries.push(entry);
        return { ...entry, id: "e", time: "t" };
      },
      list: audit.list.bind(audit),
    });
    const handler = createScimHandler({ store, bearerToken: TOKEN, baseUrl: BASE });
    const request = (method: string, path: string, body?: unknown) =>
      handler(new Request(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}` }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const { id } = (await (await request("POST", "/Users", { userName: "ana@example.test" })).json()) as { id: string };

    isAuditDown = true;
    await expect(request("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "replace", path: "active", value: false }] })).rejects.toThrow();
    await expect(request("DELETE", `/Users/${id}`)).rejects.toThrow();
    expect(await store.users.get(id)).toMatchObject({ active: true });
    expect(entries).toHaveLength(1);
  });

  it("records each change in the audit log with before and after hashes", async () => {
    const { id } = await createUser("ana@example.test");
    await call("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "replace", path: "active", value: false }] });
    await call("DELETE", `/Users/${id}`);
    await call("GET", `/Users/${id}`);
    expect(await auditActions()).toEqual(["scim.user.create -a req-1", "scim.user.update ba req-1", "scim.user.delete b- req-1"]);
    for await (const event of audit.list()) expect(event.actor).toEqual({ kind: "system", id: "scim" });
  });
});

describe("SCIM /Groups", () => {
  async function createGroup(displayName: string, members: { value: string }[] = []): Promise<Record<string, any>> {
    const response = await call("POST", "/Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName, members });
    expect(response.status).toBe(201);
    return json(response);
  }

  it("creates, gets, filters by displayName and deletes a group", async () => {
    const group = await createGroup("Writers", [{ value: "u1" }]);
    expect(group).toMatchObject({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "Writers", members: [{ value: "u1" }], meta: { resourceType: "Group" } });
    expect(await json(await call("GET", `/Groups/${group["id"]}`))).toEqual(group);
    const page = await json(await call("GET", `/Groups?filter=${encodeURIComponent('displayName eq "writers"')}`));
    expect(page["totalResults"]).toBe(1);
    expect((await call("POST", "/Groups", { displayName: "WRITERS" })).status).toBe(409);
    expect((await call("DELETE", `/Groups/${group["id"]}`)).status).toBe(204);
    expect((await call("GET", `/Groups/${group["id"]}`)).status).toBe(404);
  });

  it("adds and removes members by filter, by value list, and replaces them", async () => {
    const { id } = await createGroup("Writers", [{ value: "u1" }]);
    const patch = (Operations: unknown[]) => call("PATCH", `/Groups/${id}`, { schemas: [PATCH_OP], Operations });
    const members = async (response: Response) => ((await json(response))["members"] as { value: string }[]).map((m) => m.value);

    expect(await members(await patch([{ op: "add", path: "members", value: [{ value: "u2" }, { value: "u1" }, { value: "u3" }] }]))).toEqual(["u1", "u2", "u3"]);
    expect(await members(await patch([{ op: "remove", path: 'members[value eq "u2"]' }]))).toEqual(["u1", "u3"]);
    expect(await members(await patch([{ op: "Remove", path: "members", value: [{ value: "u1" }] }]))).toEqual(["u3"]);
    expect(await members(await patch([{ op: "replace", path: "members", value: [{ value: "u9" }] }]))).toEqual(["u9"]);
    expect(await members(await patch([{ op: "add", value: { members: [{ value: "u8" }] } }]))).toEqual(["u9", "u8"]);
    expect(await members(await patch([{ op: "remove", path: "members" }]))).toEqual([]);
  });

  it("reads core-schema-prefixed and differently cased group paths", async () => {
    const { id } = await createGroup("Writers", [{ value: "u1" }, { value: "u2" }]);
    const group = await json(
      await call("PATCH", `/Groups/${id}`, {
        schemas: [PATCH_OP],
        Operations: [
          { op: "replace", path: "urn:ietf:params:scim:schemas:core:2.0:Group:displayName", value: "Editors" },
          { op: "remove", path: 'Members[Value eq "u1"]' },
          { op: "replace", path: "urn:ietf:params:scim:schemas:extension:example:2.0:Group:costCenter", value: "42" },
        ],
      }),
    );
    expect(group).toMatchObject({ displayName: "Editors", members: [{ value: "u2" }] });
  });

  it("refuses to remove a group's displayName, and unsupported member paths", async () => {
    const { id } = await createGroup("Writers", [{ value: "u1" }]);
    const patch = (operation: unknown) => call("PATCH", `/Groups/${id}`, { schemas: [PATCH_OP], Operations: [operation] });
    const removed = await patch({ op: "remove", path: "displayName" });
    expect(removed.status).toBe(400);
    expect(await json(removed)).toMatchObject({ scimType: "mutability" });
    for (const operation of [
      { op: "remove", path: 'members[display eq "Ana"]' },
      { op: "replace", path: 'members[value eq "u1"]', value: { value: "u2" } },
      { op: "replace", path: "members.value", value: "u2" },
      { op: "remove", path: 'members[value eq "u1" or value eq "u2"]' },
    ]) {
      const response = await patch(operation);
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ scimType: "invalidPath" });
    }
    expect(await json(await call("GET", `/Groups/${id}`))).toMatchObject({ displayName: "Writers", members: [{ value: "u1" }] });
  });

  it("refuses an empty or whitespace-led group path instead of ignoring it", async () => {
    const { id } = await createGroup("Writers", [{ value: "u1" }]);
    for (const [operation, scimType] of [
      [{ op: "replace", path: "", value: { displayName: "Editors" } }, "invalidPath"],
      [{ op: "replace", path: " displayName", value: "Editors" }, "invalidPath"],
      [{ op: "remove", path: "" }, "noTarget"],
      [{ op: "remove", path: " members" }, "noTarget"],
    ] as const) {
      const response = await call("PATCH", `/Groups/${id}`, { schemas: [PATCH_OP], Operations: [operation] });
      expect(response.status, JSON.stringify(operation)).toBe(400);
      expect(await json(response)).toMatchObject({ scimType });
    }
    expect(await json(await call("GET", `/Groups/${id}`))).toMatchObject({ displayName: "Writers", members: [{ value: "u1" }] });
  });

  it("renames a group", async () => {
    const { id } = await createGroup("Writers");
    const group = await json(await call("PATCH", `/Groups/${id}`, { schemas: [PATCH_OP], Operations: [{ op: "replace", value: { displayName: "Editors" } }] }));
    expect(group["displayName"]).toBe("Editors");
  });
});
