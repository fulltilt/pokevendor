import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockTx = {
  deal: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  dealItem: {
    update: vi.fn(),
  },
  inventoryItem: {
    create: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
};

const mockPrisma = {
  $transaction: vi.fn(async (callback: (tx: typeof mockTx) => unknown) => {
    return callback(mockTx);
  }),
};

vi.mock("@prisma/client", () => {
  return {
    PrismaClient: vi.fn(() => mockPrisma),
  };
});

const buildApp = async () => {
  vi.resetModules();
  const { default: dealsRouter } = await import("./deals.ts");
  const app = express();
  app.use(express.json());
  app.use("/api/deals", dealsRouter);
  return app;
};

describe("POST /api/deals/:dealId/finalize", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("discounts incoming item prices before finalizing the deal", async () => {
    const discountedItem = {
      id: "incoming-item-1",
      dealId: "deal-1",
      cardId: "card-1",
      direction: "incoming",
      quantity: 1,
      price: 67.2,
      itemType: "card",
      notes: null,
      card: null,
    };

    mockTx.deal.findUnique.mockResolvedValue({
      id: "deal-1",
      location: "Card Show",
      status: "pending",
      items: [
        {
          id: "incoming-item-1",
          dealId: "deal-1",
          cardId: "card-1",
          direction: "incoming",
          quantity: 1,
          price: 84,
          itemType: "card",
          notes: null,
          card: null,
        },
      ],
    });

    mockTx.dealItem.update.mockResolvedValue(discountedItem);
    mockTx.deal.update.mockResolvedValue({
      id: "deal-1",
      location: "Card Show",
      status: "finalized",
      dateFinalized: new Date(),
      items: [discountedItem],
    });

    const app = await buildApp();
    const response = await request(app)
      .post("/api/deals/deal-1/finalize")
      .send({ outgoingTradePercentage: 80 });

    expect(response.status).toBe(200);
    expect(mockTx.dealItem.update).toHaveBeenCalledWith({
      where: { id: "incoming-item-1" },
      data: { price: 67.2 },
    });
    expect(mockTx.deal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "deal-1" },
        data: expect.objectContaining({
          status: "finalized",
          finalizedTradePercentage: 80,
        }),
      }),
    );
    expect(response.body.incoming[0].price).toBe(67.2);
  });

  it("defaults to 80% discount when finalize payload omits trade percentage", async () => {
    const discountedItem = {
      id: "incoming-item-2",
      dealId: "deal-2",
      cardId: "card-2",
      direction: "incoming",
      quantity: 1,
      price: 66.58,
      itemType: "card",
      notes: null,
      card: null,
    };

    mockTx.deal.findUnique.mockResolvedValue({
      id: "deal-2",
      location: "Card Show",
      status: "pending",
      items: [
        {
          id: "incoming-item-2",
          dealId: "deal-2",
          cardId: "card-2",
          direction: "incoming",
          quantity: 1,
          price: 83.22,
          itemType: "card",
          notes: null,
          card: null,
        },
      ],
    });

    mockTx.dealItem.update.mockResolvedValue(discountedItem);
    mockTx.deal.update.mockResolvedValue({
      id: "deal-2",
      location: "Card Show",
      status: "finalized",
      dateFinalized: new Date(),
      items: [discountedItem],
    });

    const app = await buildApp();
    const response = await request(app).post("/api/deals/deal-2/finalize");

    expect(response.status).toBe(200);
    expect(mockTx.dealItem.update).toHaveBeenCalledWith({
      where: { id: "incoming-item-2" },
      data: { price: 66.58 },
    });
    expect(mockTx.deal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "deal-2" },
        data: expect.objectContaining({
          status: "finalized",
          finalizedTradePercentage: 80,
        }),
      }),
    );
    expect(response.body.incoming[0].price).toBe(66.58);
  });

  it("applies sell percentage to outgoing items so the total hits the target exactly", async () => {
    const outgoing = [
      { id: "out-1", cardId: "card-a", price: 70, quantity: 1 },
      { id: "out-2", cardId: "card-b", price: 70, quantity: 1 },
      { id: "out-3", cardId: "card-c", price: 70, quantity: 1 },
    ].map((item) => ({
      ...item,
      dealId: "deal-3",
      direction: "outgoing",
      itemType: "card",
      notes: null,
      card: null,
    }));

    mockTx.deal.findUnique.mockResolvedValue({
      id: "deal-3",
      location: "Card Show",
      status: "pending",
      items: outgoing,
    });
    mockTx.inventoryItem.findMany.mockImplementation(
      async ({ where }: { where: { cardId: string } }) => [
        { id: `inv-${where.cardId}`, cardId: where.cardId, quantity: 1 },
      ],
    );
    mockTx.deal.update.mockResolvedValue({
      id: "deal-3",
      status: "finalized",
      items: outgoing,
    });

    const app = await buildApp();
    // 190 / 210 = 90.4762%
    const response = await request(app)
      .post("/api/deals/deal-3/finalize")
      .send({ outgoingTradePercentage: 80, sellPercentage: 90.4762 });

    expect(response.status).toBe(200);
    const prices = mockTx.dealItem.update.mock.calls.map(
      ([arg]: [{ data: { price: number } }]) => arg.data.price,
    );
    expect(prices).toHaveLength(3);
    expect(Number(prices.reduce((a, b) => a + b, 0).toFixed(2))).toBe(190);
  });

  it("leaves outgoing prices untouched when sellPercentage is omitted", async () => {
    mockTx.deal.findUnique.mockResolvedValue({
      id: "deal-4",
      location: "Card Show",
      status: "pending",
      items: [
        {
          id: "out-1",
          dealId: "deal-4",
          cardId: "card-a",
          direction: "outgoing",
          quantity: 1,
          price: 50,
          itemType: "card",
          notes: null,
          card: null,
        },
      ],
    });
    mockTx.inventoryItem.findMany.mockResolvedValue([
      { id: "inv-a", cardId: "card-a", quantity: 1 },
    ]);
    mockTx.deal.update.mockResolvedValue({
      id: "deal-4",
      status: "finalized",
      items: [],
    });

    const app = await buildApp();
    const response = await request(app).post("/api/deals/deal-4/finalize");

    expect(response.status).toBe(200);
    expect(mockTx.dealItem.update).not.toHaveBeenCalled();
  });
});
