// Prints an argon2id hash for NUVIO_PASSWORD_HASH. Ships in the Docker image so the
// password can be hashed on the server without dev tooling:
//   docker compose run --rm --no-deps app node server/dist/cli/hash-password.js
// With no argument the password is read from stdin (keeps it out of shell history).
import { createInterface } from "node:readline";
import argon2 from "argon2";

async function readPassword(): Promise<string> {
  const fromArgs = process.argv.slice(2).join(" ");
  if (fromArgs) return fromArgs;
  if (process.stdin.isTTY) process.stderr.write("Family password: ");
  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    rl.close();
    return line.replace(/\r$/, "");
  }
  return "";
}

const password = await readPassword();
if (!password) {
  console.error("No password given (pass it as an argument or on stdin).");
  process.exit(1);
}
const hash = await argon2.hash(password, {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1
});
// Single quotes matter: docker compose would otherwise expand the `$` parts of
// the hash as variables. Paste the whole line into deploy/.env.
console.log(`NUVIO_PASSWORD_HASH='${hash}'`);
