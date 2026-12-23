# Example: a page for a backend

The other examples end with a `backend` object. `connectBackend` from `@molat/sync/backend` puts one behind `<molat-editor>`:

```ts
const opened = await connectBackend(backend, "my-document", document.querySelector("molat-editor")!);
```

[Connect a backend to the editor](../../../docs/backend/connect.md) explains it. This example is the page around that call, for any kind of backend: the toolbar, the sync status, who else is here, and the choice after someone else saved first. It is one file, [`src/index.ts`](src/index.ts).

## Try it, and the tests

`apps/playground/src/backends.ts` opens this page on each example backend. For the one without a server, run `npm run dev -w @molat/playground` and open `http://localhost:5199/backends.html`.

- `apps/playground/e2e/backends.spec.ts` runs it in Chromium: two people in one document on [REST + SSE](../rest-sse/README.md), on the [Appwrite](../appwrite/README.md) mock and on [molat-server](../../../packages/backend-molat/src/backend.ts), save and load on [plain REST](../rest/README.md), and two tabs with no server.
- `npx vitest run packages/sync/test/backend` covers what a browser can't easily reach, such as a backend restored from a backup or a save whose answer was lost.
