# Set up Molat

Steps to run Molat on your own machine, written for a coding agent and readable by a person. Each step ends with a check. Don't go on until the check passes.

Molat's packages are not on npm yet, so you run it from a clone, or make the packages from one (step 4). Chrome is the only supported browser for now.

You need:

- Git
- Node 22.18 or newer, with npm
- Docker with Compose, only for step 5 (molat-server)
- free ports: 5199 for the playground; 8080, 5432 and 9000 for molat-server

The commands are for a POSIX shell such as bash.

## 1. Clone and install

```bash
git clone https://github.com/ArnabChatterjee20k/molat.git
cd molat
npm install
```

Run every command below from this `molat` folder. There is no build step: the packages run from their TypeScript source.

**Check:** this prints `v22.18` or higher, then lists `@molat/engine`.

```bash
node --version
npm ls @molat/engine --depth=0
```

## 2. Run one test file

```bash
npx vitest run packages/engine/test/editor.test.ts
```

**Check:** the command exits with code 0 and the summary shows no failed tests.

## 3. Run the playground

The playground is a web app with every editor feature. This command keeps running, so start it in the background or in a second terminal:

```bash
npm run dev -w @molat/playground
```

**Check:** when it has started, this prints `200`.

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:5199/
```

Then open `http://localhost:5199/` in Chrome. Two editors show one document: type in one, and the text appears in the other. Stop the playground with Ctrl+C when you are done.

## 4. Use Molat in your own project (optional)

This makes the packages as npm would have them, in a folder `molat-packages` beside the clone:

```bash
node test-support/release/pack.ts ../molat-packages
```

**Check:** it prints one `.tgz` file for each package, such as `molat-engine-0.0.0.tgz`.

Then install them in your project, here a new folder beside the clone. Install them all at once: they ask for each other, and npm can't download the others.

```bash
mkdir ../my-notes
cd ../my-notes
npm init -y
npm install vite typescript yjs ../molat-packages/*.tgz
```

**Check:** in that folder, this prints `true`.

```bash
node --input-type=module -e 'import { createEditor } from "@molat/engine"; console.log(createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } }).doc.blocks.length === 1)'
```

Go on with [a whole page on a GitHub repository](https://arnabchatterjee20k.github.io/molat/docs/git-repo-or-obsidian-vault.md), or with [a backend of your own](https://arnabchatterjee20k.github.io/molat/docs/bring-your-own-backend.md). Go back to the `molat` folder for the steps below.

After you update the clone, make the packages again, delete `node_modules/@molat` and `package-lock.json` in your project, and install again: the version number doesn't change yet, so npm would keep the old ones.

## 5. Start molat-server (optional)

You need this only for collaboration through a server, image uploads, or agents that edit over MCP. Docker Compose starts it with Postgres and MinIO, a file store:

```bash
docker compose -f deploy/compose/docker-compose.yml up -d --build --wait
```

**Check:** this prints `200`, which means the server and its storage are ready.

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/readyz
```

The ports open on `127.0.0.1` only, and tokens are signed with a development secret that anyone can read in the repository. Set `MOLAT_AUTH_SECRET` to your own secret, at least 32 characters, before other machines can reach the server.

## 6. Connect an agent to a document (optional)

This needs the server from step 5. Make a token that lets an agent called `notes-bot` edit the document `doc-42` for an hour:

```bash
export MOLAT_AUTH_SECRET=dev-only-secret-change-me-before-exposing
AGENT_TOKEN=$(npm run --silent token -w @molat/server -- notes-bot doc-42 edit 3600 agent)
```

**Check:** the server lists its tools. The answer is JSON and includes `read_document`.

```bash
curl -s -X POST http://127.0.0.1:8080/mcp/doc-42 \
  -H "Authorization: Bearer $AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Stop the server when you are done. Its documents are kept for the next start; add `-v` to delete them too.

```bash
docker compose -f deploy/compose/docker-compose.yml down
```

## Next

- [The rules for editing a Molat document](https://arnabchatterjee20k.github.io/molat/agents.md): the setup prompt, for the agent that will edit.
- [Every docs page, as Markdown](https://arnabchatterjee20k.github.io/molat/llms.txt)
- [Connect an agent over MCP](https://arnabchatterjee20k.github.io/molat/docs/connect-an-agent.md): tokens, tools, errors and limits.
- [AGENTS.md](https://github.com/ArnabChatterjee20k/molat/blob/main/AGENTS.md): read this before you change Molat itself.
