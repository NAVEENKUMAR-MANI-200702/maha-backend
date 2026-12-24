import { applyLocalEnv, assertLocalTarget, closeLocalDatabase } from "./localEnv";

applyLocalEnv();

const ROLES = ["user", "admin", "delivery-agent"] as const;

async function main() {
  assertLocalTarget(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME ?? "");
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

  // Also mark the profile complete, so this user can place orders (requireCompletedCustomer).
  await userRepository.updateUserFields(match.uid, {
    role: role as (typeof ROLES)[number],
    phoneNumber: match.phoneNumber || "+919999900000",
    phoneVerified: true,
    profileCompleted: true,
  });
  console.log(`${match.email} is now ${role} (phone verified, profile complete).`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(closeLocalDatabase);
