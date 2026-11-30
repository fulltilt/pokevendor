#!/usr/bin/env node

/**
 * One-time backfill: add manual incoming items from already-finalized deals to inventory.
 * Mirrors finalize: creates placeholder Card `manual-<type>-<dealItemId>`, links DealItem.cardId,
 * and creates an InventoryItem. Dry-run by default.
 *
 * Usage:
 *   npm run backfill:manual-deal-inventory                     # dry run, lists candidates
 *   npm run backfill:manual-deal-inventory -- --exclude id1,id2  # skip items already sold/traded
 *   npm run backfill:manual-deal-inventory -- --apply           # write changes
 */

import { PrismaClient } from "@prisma/client";
import { config } from "dotenv";
import { resolve } from "path";

if (!process.env.DATABASE_URL) {
  config({ path: resolve(import.meta.dirname, "../apps/api/.env") });
}

const prisma = new PrismaClient();

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const excludeIdx = args.indexOf("--exclude");
const excluded = new Set(
  excludeIdx >= 0
    ? (args[excludeIdx + 1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
);

const main = async () => {
  const items = await prisma.dealItem.findMany({
    where: {
      cardId: null,
      direction: "incoming",
      itemType: { not: "cash" },
      deal: { status: "finalized" },
    },
    include: { deal: true },
    orderBy: { deal: { dateFinalized: "asc" } },
  });

  const candidates = items.filter((item) => !excluded.has(item.id));

  console.log(
    `Found ${items.length} manual incoming item(s) in finalized deals; ${candidates.length} after exclusions.\n`,
  );
  for (const item of candidates) {
    const date = item.deal.dateFinalized?.toISOString().slice(0, 10) ?? "?";
    console.log(
      `  ${item.id}  ${date}  ${item.itemType.padEnd(6)}  x${item.quantity}  $${item.price.toFixed(2)}  ${item.notes ?? "(no name)"}  @ ${item.deal.location ?? "Deal"}`,
    );
  }

  if (!apply) {
    console.log(
      "\nDry run only. Exclude anything you no longer have with --exclude, then re-run with --apply.",
    );
    return;
  }

  await prisma.$transaction(async (tx) => {
    for (const item of candidates) {
      const itemType = item.itemType || "card";
      const cardId = `manual-${itemType}-${item.id}`;
      const pct = item.deal.finalizedTradePercentage;
      // DealItem.price was discounted at finalize; undo it to recover market price.
      const marketPrice =
        pct && pct > 0
          ? Number((item.price / (pct / 100)).toFixed(2))
          : item.price;

      await tx.card.upsert({
        where: { id: cardId },
        update: {},
        create: {
          id: cardId,
          tcgPlayerId: null,
          data: {
            name: item.notes?.trim() || "Manual Entry",
            number: null,
            images: {},
            set: { name: "Manual Entry", releaseDate: null },
            manual: true,
            itemType,
          },
        },
      });

      await tx.dealItem.update({ where: { id: item.id }, data: { cardId } });

      await tx.inventoryItem.create({
        data: {
          cardId,
          quantity: item.quantity,
          type: itemType,
          condition: itemType === "card" ? (item.condition ?? "NM") : null,
          storageType: itemType === "card" ? "in_case" : "not_in_case",
          pricePurchasedAt: item.price,
          purchasedAt: item.deal.dateFinalized ?? item.deal.createdAt,
          purchasedFrom: item.deal.location || "Deal",
          priceCurrentAsk: marketPrice,
          notes: item.notes ?? null,
        },
      });
    }
  });

  console.log(`\nBackfilled ${candidates.length} item(s) into inventory.`);
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
