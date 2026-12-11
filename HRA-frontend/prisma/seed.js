// prisma/seed.js
// Legacy keyword/rule seeding was retired; RBAC accounts are created via `npm run seed:users`.

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  console.log("No reference keyword seeding required. Run `npm run seed:users` to create RBAC accounts.");
}

main()
  .catch((e) => {
    console.error("Seed failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
