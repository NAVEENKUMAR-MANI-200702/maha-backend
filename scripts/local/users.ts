import { applyLocalEnv, assertLocalTarget } from "./localEnv";

applyLocalEnv();

const ROLES = ["user", "admin", "delivery-agent"] as const;

async function main() {
  const { env } = await import("../../src/config/env");
  assertLocalTarget(process.env.DYNAMODB_ENDPOINT, (process.env.DYNAMODB_TABLE_NAME ?? ""));
  const { userRepository } = await import("../../src/repositories/userRepository");

  const [email, role] = process.argv.slice(2);

  if (!email) {
    const users = await userRepository.listAllUsers();
    if (users.length === 0) console.log("No users yet.");
    for (const user of users) {
      console.log(`${user.email}\t${user.uid}\t${user.role}`);
    }
    return;
  }

  if (!role || !(ROLES as readonly string[]).includes(role)) {
    console.error(`Role must be one of: ${ROLES.join(", ")}`);
    process.exit(1);
  }

  const users = await userRepository.listAllUsers();
  const match = users.find((user) => user.email.toLowerCase() === email.toLowerCase());
  if (!match) {
    console.error(`No local user with email ${email}. Sign in once first.`);
    process.exit(1);
  }

  await userRepository.updateUserFields(match.uid, { role: role as (typeof ROLES)[number] });
  console.log(`${match.email} is now ${role}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
