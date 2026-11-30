#!/usr/bin/env node

/**
 * One-time fix: shift date-only purchase dates stored at 00:00 UTC to 12:00 UTC so they
 * display on the intended day in Pacific time. Dry-run by default.
 *
 * Usage:
 *   npm run fix:purchase-dates            # dry run, shows count
 *   npm run fix:purchase-dates -- --apply # write changes
 */

import { PrismaClient } from "@prisma/client";
import { config } from "dotenv";
import { resolve } from "path";

if (!process.env.DATABASE_URL) {
  config({ path: resolve(import.meta.dirname, "../apps/api/.env") });
}

const prisma = new PrismaClient();
const apply = process.argv.includes("--apply");

const main = async () => {
  const [{ count }] = await prisma.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*) AS count FROM "InventoryItem"
    WHERE "purchasedAt"::time = '00:00:00'
  `;
  console.log(`Found ${count} inventory row(s) with purchase date at 00:00 UTC.`);

  if (!apply) {
    console.log("Dry run only. Re-run with --apply to shift them to 12:00 UTC.");
    return;
  }

  const updated = await prisma.$executeRaw`
    UPDATE "InventoryItem"
    SET "purchasedAt" = "purchasedAt" + INTERVAL '12 hours'
    WHERE "purchasedAt"::time = '00:00:00'
  `;
  console.log(`Updated ${updated} row(s).`);
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
