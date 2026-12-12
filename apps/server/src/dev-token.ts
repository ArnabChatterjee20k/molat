// Prints a dev token: node src/dev-token.ts <actor> <documentId|*> [read|comment|suggest|edit] [ttlSeconds]
import { accessLevels, signToken, type Access } from "./auth.ts";

const [actor, doc, access = "edit", ttl = "3600"] = process.argv.slice(2);
const secret = process.env.MOLAT_AUTH_SECRET;
if (!secret || !actor || !doc || !accessLevels.includes(access as Access) || !(Number(ttl) > 0)) {
  console.error("usage: MOLAT_AUTH_SECRET=... node src/dev-token.ts <actor> <documentId|*> [read|comment|suggest|edit] [ttlSeconds]");
  process.exit(1);
}
console.log(signToken(secret, { sub: actor, doc, access: access as Access, exp: Math.floor(Date.now() / 1000) + Number(ttl) }));
