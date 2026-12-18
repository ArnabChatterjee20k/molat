---
name: molat-backend-adapter
description: Connect the Molat editor to a developer's own backend. Finds what the backend is (Appwrite, Supabase, Firebase, a REST or WebSocket API, a Go or Python service, a database), picks the @molat/backend contracts it can provide, writes the adapter, and runs the @molat/backend-conformance kit until every rule that applies passes, with any rule it can't keep declared as a known gap. Use when someone asks to use Molat with their backend, write a Molat backend adapter, or make an adapter pass the conformance kit.
---

# Write a Molat backend adapter

The full skill ships with the conformance kit, so a coding agent finds it in `node_modules/@molat/backend-conformance/skills/molat-backend-adapter/SKILL.md` after `npm install`. In this repo it is `packages/backend-conformance/skills/molat-backend-adapter/SKILL.md`. Read that file and follow it.
