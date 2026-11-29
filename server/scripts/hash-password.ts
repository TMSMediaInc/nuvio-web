// Usage: npm run hash-password -- "your family password"
// Prints an argon2id hash for NUVIO_PASSWORD_HASH.
import { loadDotEnv } from "../src/lib/dotenv.js";
loadDotEnv();
import argon2 from "argon2";

const password = process.argv.slice(2).join(" ");
if (!password) {
  console.error('Usage: npm run hash-password -- "your family password"');
  process.exit(1);
}
const hash = await argon2.hash(password, {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1
});
console.log(hash);
