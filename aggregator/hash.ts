// Prints the 12-char card id for each session id given.
// Usage: bun aggregator/hash.ts <session_id> [...]
import { createHash } from "node:crypto";

for (const id of process.argv.slice(2)) {
  console.log(createHash("sha256").update(id).digest("hex").slice(0, 12), id);
}
