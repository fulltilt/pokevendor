#!/usr/bin/env node

/**
 * Link cards to TCGPlayer products by collector number using the TCGCSV catalog mirror.
 *
 * Usage:
 *   node --import tsx scripts/sync-tcgplayer-products.ts --set-id <setId> [--group-id <n>] [--dry-run] [--force] [--verbose] [--report <file>]
 *
 * Examples:
 *   node --import tsx scripts/sync-tcgplayer-products.ts --set-id sv8pt5 --dry-run
 *   node --import tsx scripts/sync-tcgplayer-products.ts --set-id zsv10pt5 --group-id 24325
 *
 * --set-id    Card id prefix in the DB (cards are `<setId>-<number>`).
 * --group-id  TCGPlayer group id. Falls back to overrides file, then auto-match by set name.
 * --force     Overwrite existing tcgPlayerId values that point at a different card or outside the group.
 * --report    Write a JSON report (matches, variants, unmatched) to this path.
 *
 * Manual fixes live in scripts/tcgplayer-overrides.json:
 *   { "sets": { "<setId>": <groupId> }, "cards": { "<cardId>": "<productId>" }, "ignoreProducts": [<productId>] }
 */

import { PrismaClient } from "@prisma/client";
import { config } from "dotenv";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

if (!process.env.DATABASE_URL) {
  config({ path: resolve(import.meta.dirname, "../apps/api/.env") });
}

const TCGCSV_BASE = "https://tcgcsv.com/tcgplayer/3";
const OVERRIDES_PATH = resolve(import.meta.dirname, "tcgplayer-overrides.json");

type Overrides = {
  sets?: Record<string, number>;
  cards?: Record<string, string>;
  ignoreProducts?: Array<number | string>;
};

type TcgGroup = { groupId: number; name: string; abbreviation?: string };

type TcgProduct = {
  productId: number;
  name: string;
  extendedData?: Array<{ name: string; value: string }>;
};

type CardRow = {
  id: string;
  tcgPlayerId: string | null;
  tcgPlayerGroupId: number | null;
  data: unknown;
};

type Args = {
  setId: string;
  groupId: number | null;
  dryRun: boolean;
  force: boolean;
  verbose: boolean;
  reportPath: string | null;
};

const prisma = new PrismaClient();

const parseArgs = (): Args => {
  const args = process.argv.slice(2);
  const getValue = (flag: string): string | null => {
    const idx = args.indexOf(flag);
    return idx === -1 ? null : (args[idx + 1] ?? null);
  };

  const setId = getValue("--set-id") ?? getValue("-s");
  const groupIdRaw = getValue("--group-id") ?? getValue("-g");
  const groupId = groupIdRaw ? Number.parseInt(groupIdRaw, 10) : null;

  if (!setId || (groupIdRaw && !Number.isFinite(groupId))) {
    console.error(
      "Usage: node --import tsx scripts/sync-tcgplayer-products.ts --set-id <setId> [--group-id <n>] [--dry-run] [--force] [--verbose] [--report <file>]",
    );
    process.exit(1);
  }

  return {
    setId,
    groupId,
    dryRun: args.includes("--dry-run"),
    force: args.includes("--force"),
    verbose: args.includes("--verbose"),
    reportPath: getValue("--report"),
  };
};

const loadOverrides = (): Overrides => {
  if (!existsSync(OVERRIDES_PATH)) return {};
  return JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")) as Overrides;
};

const fetchJson = async <T>(url: string): Promise<T> => {
  // TCGCSV returns 401 for Node's default fetch User-Agent.
  const res = await fetch(url, {
    headers: { "User-Agent": "pokevendor-sync/1.0" },
  }).catch((error: unknown) => {
    const cause = (error as { cause?: { message?: string } }).cause;
    throw new Error(`Request to ${url} failed: ${cause?.message ?? String(error)}`);
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  const body = (await res.json()) as { success?: boolean; results?: T };
  if (body.success === false || body.results === undefined) {
    throw new Error(`Unexpected response from ${url}`);
  }
  return body.results;
};

const normalizeName = (value: string): string =>
  value
    .replace(/♀/g, " F")
    .replace(/♂/g, " M")
    .replace(/★/g, " Star")
    .replace(/◇/g, " Prism Star")
    .replace(/δ/g, "") // TCGPlayer writes δ as a "(Delta Species)" suffix
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2014\u2013]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// "001/131" -> "1", "TG01/TG30" -> "TG1", "SV049" -> "SV49", "148a" -> "148A"
const normalizeNumber = (value: string): string | null => {
  const head = value.split("/")[0]?.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!head) return null;
  const match = /^([A-Z]*)(\d+)([A-Z]*)$/.exec(head);
  if (!match) return head;
  return `${match[1]}${Number.parseInt(match[2], 10)}${match[3]}`;
};

// Strip stacked suffixes like "(Master Ball Pattern)", "(Secret) (202)", "[Professor Oak] - 087/091", "60/197".
const baseProductName = (name: string): string => {
  let current = name.trim();
  for (;;) {
    const next = current
      .replace(/\s*\([^)]*\)$/, "")
      .replace(/\s*\[[^\]]*\]$/, "")
      .replace(/\s+-\s+[A-Za-z]*\d+[A-Za-z]*(\/[A-Za-z]*\d+)?$/, "")
      .replace(/\s+[A-Za-z]*\d+\/[A-Za-z]*\d+$/, "")
      .trim();
    if (next === current) return current;
    current = next;
  }
};

// Qualifier text after the base name, ignoring collector-number suffixes; null for the plain product.
const variantLabel = (name: string): string | null => {
  const rest = name
    .slice(baseProductName(name).length)
    .replace(/\s+-\s+[A-Za-z]*\d+[A-Za-z]*(\/[A-Za-z]*\d+)?/g, "")
    .replace(/\s+[A-Za-z]*\d+\/[A-Za-z]*\d+/g, "")
    .replace(/\(\s*[A-Za-z]*\d+\s*\)/g, "")
    .replace(/[()[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return rest || null;
};

const getField = (data: unknown, path: string[]): unknown => {
  let current: unknown = data;
  for (const key of path) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

const toStringOrNull = (value: unknown): string | null => {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
};

const resolveGroup = async (
  setId: string,
  setName: string | null,
  explicitGroupId: number | null,
  overrides: Overrides,
): Promise<TcgGroup> => {
  const groups = await fetchJson<TcgGroup[]>(`${TCGCSV_BASE}/groups`);
  const groupId = explicitGroupId ?? overrides.sets?.[setId] ?? null;

  if (groupId !== null) {
    const group = groups.find((g) => g.groupId === groupId);
    if (!group) throw new Error(`TCGPlayer group ${groupId} not found`);
    return group;
  }

  if (!setName) {
    throw new Error(
      `Set ${setId} has no set name in card data; pass --group-id or add it to the overrides file.`,
    );
  }

  // TCGPlayer prefixes most group names with a series code, e.g. "SV: Prismatic Evolutions" or "SM - Lost Thunder".
  const canonical = (name: string) =>
    normalizeName(name.replace(/black star promos?$/i, "Promo Cards"));
  const stripPrefix = (name: string) => canonical(name.replace(/^[^:]+:\s*|^[A-Za-z0-9]+ - /, ""));
  const targets = new Set([canonical(setName), canonical(`${setName} Base Set`)]);
  const exact = groups.filter(
    (g) => targets.has(canonical(g.name)) || targets.has(stripPrefix(g.name)),
  );
  if (exact.length === 1) return exact[0];

  const target = canonical(setName);
  const fuzzy = groups.filter((g) => canonical(g.name).includes(target));
  if (exact.length === 0 && fuzzy.length === 1) return fuzzy[0];

  const candidates = (exact.length > 0 ? exact : fuzzy)
    .map((g) => `  ${g.groupId}  ${g.name}`)
    .join("\n");
  throw new Error(
    `Could not pick a TCGPlayer group for "${setName}" (${setId}).` +
      (candidates ? `\nCandidates:\n${candidates}` : "") +
      `\nPass --group-id or add "${setId}": <groupId> to sets in ${OVERRIDES_PATH}.`,
  );
};

const main = async () => {
  const opts = parseArgs();
  const overrides = loadOverrides();
  const ignored = new Set((overrides.ignoreProducts ?? []).map(String));

  const cards = (await prisma.card.findMany({
    where: { id: { startsWith: `${opts.setId}-` } },
    select: { id: true, tcgPlayerId: true, tcgPlayerGroupId: true, data: true },
  })) as CardRow[];

  if (cards.length === 0) {
    throw new Error(`No cards found in DB for set prefix ${opts.setId}-`);
  }
  cards.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));

  const setName = toStringOrNull(getField(cards[0].data, ["set", "name"]));
  const group = await resolveGroup(opts.setId, setName, opts.groupId, overrides);

  console.log(`Set:   ${opts.setId} (${setName ?? "unknown name"}) — ${cards.length} cards in DB`);
  console.log(`Group: ${group.groupId} (${group.name})`);
  console.log(`Mode:  ${opts.dryRun ? "dry-run" : "write"}${opts.force ? " + force" : ""}\n`);

  const products = await fetchJson<TcgProduct[]>(
    `${TCGCSV_BASE}/${group.groupId}/products`,
  );

  const productById = new Map(products.map((p) => [String(p.productId), p]));
  const productsByNumber = new Map<string, TcgProduct[]>();
  for (const product of products) {
    if (ignored.has(String(product.productId))) continue;
    const rawNumber = product.extendedData?.find((e) => e.name === "Number")?.value;
    const number = rawNumber ? normalizeNumber(rawNumber) : null;
    if (!number) continue; // sealed product, code cards, etc.
    const list = productsByNumber.get(number) ?? [];
    list.push(product);
    productsByNumber.set(number, list);
  }

  type Match = { cardId: string; productId: string; name: string; source: string };
  type Variant = { cardId: string; productId: string; name: string; label: string | null };

  const matches: Match[] = [];
  const variants: Variant[] = [];
  const unmatchedCards: Array<{ cardId: string; number: string | null; name: string | null }> = [];
  const ambiguous: Array<{ cardId: string; candidates: string[] }> = [];
  const nameMismatches: Array<{ cardId: string; cardName: string | null; candidates: string[] }> = [];
  const warnings: string[] = [];
  const claimedProductIds = new Set<string>();

  // TCGPlayer sometimes abbreviates energy types, e.g. "Bubbly W Energy", "Fairy Charm G".
  const TYPE_LETTERS: Record<string, string> = {
    grass: "G", fire: "R", water: "W", lightning: "L", psychic: "P", fighting: "F",
    darkness: "D", metal: "M", fairy: "Y", dragon: "N", colorless: "C",
  };
  const abbreviateTypes = (name: string) =>
    name.replace(/\b(grass|fire|water|lightning|psychic|fighting|darkness|metal|fairy|dragon|colorless)\b(?=\s+energy\b|\s*$)/gi,
      (word) => TYPE_LETTERS[word.toLowerCase()]);

  const isSameName = (product: TcgProduct, cardName: string | null) => {
    if (cardName === null) return false;
    const productName = normalizeName(baseProductName(product.name));
    return (
      productName === normalizeName(cardName) ||
      productName === normalizeName(abbreviateTypes(cardName))
    );
  };

  for (const card of cards) {
    const cardName = toStringOrNull(getField(card.data, ["name"]));
    const dataNumber =
      toStringOrNull(getField(card.data, ["number"])) ??
      toStringOrNull(getField(card.data, ["localId"]));
    const idNumber = card.id.slice(opts.setId.length + 1);
    // data.number is occasionally wrong in source data, so the id suffix is tried too.
    const numberOptions = [
      ...new Set(
        [dataNumber, idNumber]
          .map((n) => (n ? normalizeNumber(n) : null))
          .filter((n): n is string => !!n),
      ),
    ];

    const overrideProductId = overrides.cards?.[card.id];
    if (overrideProductId) {
      const product = productById.get(String(overrideProductId));
      matches.push({
        cardId: card.id,
        productId: String(overrideProductId),
        name: product?.name ?? "(override)",
        source: "override",
      });
      claimedProductIds.add(String(overrideProductId));
      continue;
    }

    const lookups = numberOptions.map((n) => ({ number: n, list: productsByNumber.get(n) ?? [] }));
    const lookup =
      lookups.find((l) => l.list.some((p) => isSameName(p, cardName))) ??
      lookups.find((l) => l.list.length > 0);

    if (!lookup) {
      unmatchedCards.push({ cardId: card.id, number: dataNumber ?? idNumber, name: cardName });
      continue;
    }

    const named = cardName ? lookup.list.filter((p) => isSameName(p, cardName)) : lookup.list;
    if (named.length === 0) {
      nameMismatches.push({
        cardId: card.id,
        cardName,
        candidates: lookup.list.map((p) => `${p.productId} ${p.name}`),
      });
      continue;
    }

    let chosen: TcgProduct | undefined;
    if (named.length === 1) {
      chosen = named[0];
    } else {
      // Base product is the one with the least qualifier text, e.g. "(Prerelease)" over "(Prerelease) [Staff]".
      const labelLength = (p: TcgProduct) => variantLabel(p.name)?.length ?? 0;
      const shortest = Math.min(...named.map(labelLength));
      const best = named.filter((p) => labelLength(p) === shortest);
      if (best.length === 1) chosen = best[0];
    }

    if (!chosen) {
      ambiguous.push({
        cardId: card.id,
        candidates: named.map((p) => `${p.productId} ${p.name}`),
      });
      continue;
    }

    matches.push({
      cardId: card.id,
      productId: String(chosen.productId),
      name: chosen.name,
      source: "number",
    });
    claimedProductIds.add(String(chosen.productId));

    for (const other of named) {
      if (other === chosen) continue;
      claimedProductIds.add(String(other.productId));
      variants.push({
        cardId: card.id,
        productId: String(other.productId),
        name: other.name,
        label: variantLabel(other.name),
      });
    }

    if (dataNumber && normalizeNumber(dataNumber) !== lookup.number) {
      warnings.push(
        `${card.id}: data.number "${dataNumber}" looks wrong; matched by card id to ${chosen.productId} ${chosen.name}`,
      );
    }

    const tcgdexProductId = toStringOrNull(
      getField(card.data, ["pricing", "tcgplayer", "normal", "productId"]) ??
        getField(card.data, ["pricing", "tcgplayer", "holofoil", "productId"]) ??
        getField(card.data, ["pricing", "tcgplayer", "reverse-holofoil", "productId"]),
    );
    if (tcgdexProductId && tcgdexProductId !== String(chosen.productId)) {
      warnings.push(
        `${card.id}: TCGdex pricing says ${tcgdexProductId}, matched ${chosen.productId} (${chosen.name})`,
      );
    }
  }

  const unmatchedProducts = [...productsByNumber.values()]
    .flat()
    .filter((p) => !claimedProductIds.has(String(p.productId)))
    .map((p) => `${p.productId} ${p.name}`);

  const cardById = new Map(cards.map((c) => [c.id, c]));
  const toWrite: Match[] = [];
  const conflicts: Array<Match & { existing: string; existingName: string }> = [];
  const keptVariants: Array<Match & { existing: string; existingName: string }> = [];
  let unchanged = 0;

  for (const match of matches) {
    const card = cardById.get(match.cardId);
    const existing = card?.tcgPlayerId ?? null;
    if (existing === match.productId) {
      unchanged++;
      continue;
    }
    if (!existing) {
      toWrite.push(match);
      continue;
    }

    const existingProduct = productById.get(existing);
    const existingName = existingProduct?.name ?? "(not in this group)";
    const cardName = toStringOrNull(getField(card?.data, ["name"]));
    // An existing link to another listing of the same card (e.g. a stamped variant) is left alone.
    if (existingProduct && isSameName(existingProduct, cardName)) {
      keptVariants.push({ ...match, existing, existingName });
    } else if (opts.force) {
      toWrite.push(match);
    } else {
      conflicts.push({ ...match, existing, existingName });
    }
  }

  if (!opts.dryRun && toWrite.length > 0) {
    await prisma.$transaction(
      toWrite.map((m) =>
        prisma.card.update({
          where: { id: m.cardId },
          data: { tcgPlayerId: m.productId, tcgPlayerGroupId: group.groupId },
        }),
      ),
    );
  }

  // Group id lets the API look up TCGCSV prices; only set it where the linked product is in this group.
  const writtenIds = new Map(toWrite.map((m) => [m.cardId, m.productId]));
  const groupIdsToSet = cards
    .filter((card) => {
      const finalId = writtenIds.get(card.id) ?? card.tcgPlayerId;
      return (
        !!finalId &&
        productById.has(finalId) &&
        card.tcgPlayerGroupId !== group.groupId
      );
    })
    .map((card) => card.id);
  if (!opts.dryRun && groupIdsToSet.length > 0) {
    await prisma.card.updateMany({
      where: { id: { in: groupIdsToSet } },
      data: { tcgPlayerGroupId: group.groupId },
    });
  }

  const section = (title: string, lines: string[], limit = opts.verbose ? Infinity : 25) => {
    if (lines.length === 0) return;
    console.log(`\n${title} (${lines.length})`);
    for (const line of lines.slice(0, limit)) console.log(`  ${line}`);
    if (lines.length > limit) console.log(`  … ${lines.length - limit} more (use --verbose)`);
  };

  section(
    opts.dryRun ? "Would link" : "Linked",
    toWrite.map((m) => {
      const existing = cardById.get(m.cardId)?.tcgPlayerId;
      return `${m.cardId} → ${m.productId} ${m.name}${existing ? ` (was ${existing})` : ""}${m.source === "override" ? " [override]" : ""}`;
    }),
  );
  section(
    "Conflicts — existing tcgPlayerId points at a different card (rerun with --force to fix)",
    conflicts.map(
      (c) => `${c.cardId}: has ${c.existing} ${c.existingName}, matched ${c.productId} ${c.name}`,
    ),
  );
  section(
    "Kept — existing tcgPlayerId is another listing of the same card",
    keptVariants.map(
      (c) => `${c.cardId}: keeps ${c.existing} ${c.existingName} (base is ${c.productId} ${c.name})`,
    ),
  );
  section(
    "Ambiguous — several products share this number; add the right one to overrides.cards",
    ambiguous.map((a) => `${a.cardId}: ${a.candidates.join(" | ")}`),
  );
  section(
    "Name mismatch — number matched but no product has this card's name (not linked; use overrides.cards)",
    nameMismatches.map(
      (m) => `${m.cardId} "${m.cardName ?? "?"}": ${m.candidates.join(" | ")}`,
    ),
  );
  section(
    "Cards with no TCGPlayer product",
    unmatchedCards.map((c) => `${c.cardId} #${c.number ?? "?"} ${c.name ?? ""}`),
  );
  section("TCGPlayer products with no card in DB", unmatchedProducts);
  section("Warnings", warnings);
  if (opts.verbose) {
    section(
      "Variant products (separate TCGPlayer listings for the same card)",
      variants.map((v) => `${v.cardId} → ${v.productId} ${v.name}`),
    );
  }

  console.log("\nSummary");
  console.log(`  Cards in DB:            ${cards.length}`);
  console.log(`  Card products in group: ${[...productsByNumber.values()].flat().length}`);
  console.log(`  Matched:                ${matches.length}`);
  console.log(`  ${opts.dryRun ? "Would update" : "Updated"}:${opts.dryRun ? "           " : "                "}${toWrite.length}`);
  console.log(`  Unchanged:              ${unchanged}`);
  console.log(`  Conflicts:              ${conflicts.length}`);
  console.log(`  Kept variant links:     ${keptVariants.length}`);
  console.log(`  Ambiguous:              ${ambiguous.length}`);
  console.log(`  Name mismatches:        ${nameMismatches.length}`);
  console.log(`  Variant products:       ${variants.length}`);
  console.log(`  Unmatched cards:        ${unmatchedCards.length}`);
  console.log(`  Unmatched products:     ${unmatchedProducts.length}`);

  if (opts.reportPath) {
    const reportFile = resolve(process.cwd(), opts.reportPath);
    writeFileSync(
      reportFile,
      JSON.stringify(
        {
          setId: opts.setId,
          group,
          matches,
          conflicts,
          keptVariants,
          ambiguous,
          nameMismatches,
          variants,
          unmatchedCards,
          unmatchedProducts,
          warnings,
        },
        null,
        2,
      ),
    );
    console.log(`\nReport written to ${reportFile}`);
  }
};

main()
  .catch((error) => {
    console.error("Fatal:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
