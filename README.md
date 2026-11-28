# PokeVendor - Card Inventory & Deal Tracker

A full-stack application for tracking Pokémon card inventory and managing trades at card shows.

## Features

- **Card Search**: Search for cards with similar layout to collectr.com
- **Inventory Tracker**: Track cards with detailed metadata (purchase price, date, location, etc.)
- **Deal Tracker**: Create deals with incoming/outgoing items, track net cash, manage locations
- **Dark Mode UI**: Modern, dark-themed interface optimized for show environments
- **Responsive Grid**: Many cards per line for quick lookup

## Project Structure

```
pokevendor/
├── apps/
│   ├── api/          # Express backend
│   └── web/          # React + Vite frontend
├── prisma/           # Database schema
├── docker-compose.yml
└── README.md
```

## Getting Started

## Card Recognition Playbook

For the Stage 1 URL-based hashing workflow (import -> hash backfill -> recognize), see:

- [HASHING_PLAYBOOK_README.md](HASHING_PLAYBOOK_README.md)

### Prerequisites

- Docker & Docker Compose
- Node.js 22+ (for local development)
- PostgreSQL 16+ with pgvector (included in Docker)

### Quick Start with Docker

```bash
docker-compose up
```

This will start:

- **Frontend**: http://localhost:3000
- **API**: http://localhost:3001
- **Database**: PostgreSQL on port 5432

### Local Development

#### Backend Setup

```bash
cd apps/api
npm install
npx prisma db push
npm run dev
```

#### Frontend Setup

```bash
cd apps/web
npm install
npm run dev
```

## Database Schema

### Card

- `id`: Card identifier
- `data`: JSON metadata
- `tcgPlayerId`: TCGPlayer ID for price lookups
- `embedding`: Vector embedding (future: card scanning)

### InventoryItem

Tracks individual cards with metadata:

- `quantity`, `storageType` (in_case/not_in_case)
- `pricePurchasedAt`, `purchasedAt`, `purchasedFrom`
- `priceCurrentAsk`, `priceSold`, `soldAt`, `soldTo`

### Deal

Manages show trades:

- `location`: Where the deal occurs
- `incoming`/`outgoing`: List of items
- `status`: pending/finalized

### DealItem

Individual items in a deal:

- Supports cards, sealed product, and cash
- Quantity and price tracking

### DealLocation

Custom locations (e.g., "East Bay Card Show", "Facebook Marketplace")

## API Endpoints

### Cards

- `GET /api/cards/search?q=<query>` - Search cards
- `GET /api/cards/:id` - Get card details

### Inventory

- `GET /api/inventory` - List inventory (filterable by storageType)
- `POST /api/inventory` - Add item
- `PATCH /api/inventory/:id` - Update item
- `DELETE /api/inventory/:id` - Remove item

### Deals

- `GET /api/deals` - List deals
- `POST /api/deals` - Create deal
- `GET /api/deals/:dealId` - Get deal details
- `POST /api/deals/:dealId/items` - Add item
- `PATCH /api/deals/items/:itemId` - Update item quantity/price
- `POST /api/deals/:dealId/finalize` - Finalize deal

### Locations

- `GET /api/locations` - List locations
- `POST /api/locations` - Create location

## Environment Variables

### Backend (.env)

```
DATABASE_URL=postgresql://user:password@host:5432/dbname
PORT=3001
NODE_ENV=development
```

### Frontend

Auto-proxies to `http://localhost:3001/api`

## Database Transfer (Export/Import)

To transfer this project and all its data to another laptop:

### On the Source Laptop

Create a compressed database dump:

```bash
npm run db:backup
```

This creates a `.sql.gz` file in the `backups/` directory with a timestamp. Copy this file to your destination laptop.

### On the Destination Laptop

After cloning the repo and copying the backup file:

1. Start the database service:

```bash
docker compose up -d db
```

2. Wait for the database to be healthy (check with `docker compose ps`).

3. Restore from the backup file:

```bash
npm run db:restore -- backups/your-backup-file.sql.gz
```

Or restore the most recent backup automatically:

```bash
npm run db:restore
```

4. Start the full application:

```bash
docker compose up
```

Your inventory, deals, and all card data will be restored.

## Adding New Card Sets

Card data comes from [TCGdex](https://api.tcgdex.net/v2/en/sets); TCGPlayer links (used for prices) are matched from the [TCGCSV](https://tcgcsv.com) catalog by collector number and card name.

### One-time setup

The scripts run on the host (not in Docker), so install dependencies and generate the Prisma client once:

```bash
npm install
(cd apps/api && npx prisma generate)
docker compose up -d db
```

### Steps

1. Find the set id at https://api.tcgdex.net/v2/en/sets (e.g. `me06` for Delta Reign).

2. Import the cards (the card count is fetched from TCGdex; pass `me06:141` to override):

```bash
npm run import:set -- me06
```

3. Preview the TCGPlayer links, then apply them:

```bash
npm run sync:tcgplayer-products -- --set-id me06 --dry-run
npm run sync:tcgplayer-products -- --set-id me06
```

The summary should show `Name mismatches: 0` and `Unmatched cards: 0`. New cards are searchable and priced right away; no API rebuild is needed.

### Fixing cards that don't match

Manual fixes go in `scripts/tcgplayer-overrides.json` and are reused on every run:

```json
{
  "sets": { "svp": 22872 },
  "cards": { "sm8-177": "179006" },
  "ignoreProducts": []
}
```

- `sets`: TCGPlayer group id for a set the script can't find by name (it prints candidate groups when this happens).
- `cards`: pin a card id to a TCGPlayer product id (shown in the "Name mismatch" / "Ambiguous" output).
- `ignoreProducts`: TCGPlayer product ids to skip.

Existing links are never overwritten unless you add `--force`, which only replaces links that point at a different card.

### Copying card updates to another database

To bring card data (including new sets and TCGPlayer links) into another database without touching its inventory, deals, or price history:

```bash
# On the laptop with the updated cards
npm run db:export-cards

# On the other laptop, with the exported file in backups/
npm run db:merge-cards -- backups/card-data-YYYYMMDD-HHMMSS.sql.gz
```

The merge backs up the target database first and never deletes cards. Do not use `db:restore` for this — it replaces the whole database.

## Price Integration

To integrate TCGPlayer prices, fetch from:

```
https://infinite-api.tcgplayer.com/price/history/{tcgPlayerId}/detailed?range=month
```

Example: https://infinite-api.tcgplayer.com/price/history/676096/detailed?range=month

## Future Enhancements

- Card scanning via image embedding + pgvector
- TCGPlayer price sync automation
- Multi-user support with authentication
- Export/reporting for tax or collection tracking
- Photo upload for card verification
- Batch import from CSV/Excel
- Mobile app for on-the-go deal tracking
- Analytics dashboard (show performance, trending cards)
- Wishlist/buying guide
- Integration with other marketplaces (eBay, StockX, etc.)

## License

MIT
