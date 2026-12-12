---
id: 5
title: Server: collaboration rooms and persistence (Postgres + MinIO)
status: in-progress
owner: agent-server
branch: feat/server-collab
---

## Goal
apps/server (molat-server): real-time sync of Yjs documents over WebSocket, stored in Postgres + S3-compatible storage, runnable with one docker compose command.

## Scope
- WebSocket rooms per document id using the Yjs sync and awareness protocols (y-protocols). Treat the Y.Doc as opaque; the document-shaped binding is issue 8.
- Persistence: updates appended to Postgres (`document_updates`), periodic compaction into a snapshot object in S3/MinIO (`documents/<id>/snapshots/<version>.bin`), load = latest snapshot + later updates. Document metadata table.
- Auth hook: a pluggable `authorize(token, documentId) → { actor, access: read|comment|suggest|edit }` with a dev implementation (shared secret / JWT HS256).
- Health (/healthz), readiness, Prometheus-style metrics (/metrics): rooms, connections, update rate.
- deploy/compose/docker-compose.yml: postgres, minio (+ bucket init), molat-server. Env vars documented in the PR table.
- Graceful shutdown flushes pending updates.

## Done when
Integration test: two clients edit the same doc, both converge, server restarts, doc reloads identical (use testcontainers or the compose stack; if CI can't run Docker, run locally and attach real output). Typecheck and tests green.
