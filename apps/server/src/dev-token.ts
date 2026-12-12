// Prints a dev token: node src/dev-token.ts <actor> <documentId|*> [read|comment|suggest|edit] [ttlSeconds] [user|agent|system]
import { accessLevels, actorKinds, signToken, type Access, type ActorKind } from "./auth.ts";

const [actor, doc, access = "edit", ttl = "3600", kind = "user"] = process.argv.slice(2);
const secret = process.env.MOLAT_AUTH_SECRET;
if (!secret || !actor || !doc || !accessLevels.includes(access as Access) || !(Number(ttl) > 0) || !actorKinds.includes(kind as ActorKind)) {
  console.error("usage: MOLAT_AUTH_SECRET=... node src/dev-token.ts <actor> <documentId|*> [read|comment|suggest|edit] [ttlSeconds] [user|agent|system]");
  process.exit(1);
}
const exp = Math.floor(Date.now() / 1000) + Number(ttl);
console.log(signToken(secret, { sub: actor, doc, access: access as Access, exp, kind: kind as ActorKind }));
