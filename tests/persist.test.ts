/**
 * Snapshot persistence round-trip: serialize a populated Store, restore it
 * into a fresh Store (simulating a crash + restart), and verify carts,
 * orders, confirmations and order sequencing survive.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Order, type Confirmation } from "../src/store.js";

test("serializeState/loadState round-trips users, cart, orders and confirmations", () => {
  const a = new Store({ confirmationTtlMs: 600_000, timeScale: 1 });
  const { userId } = a.issueEvalToken({ diet: "veg", allergens: ["peanut"], city: "Mumbai", budgetPaise: 50_000 });
  const u = a.user(userId);
  u.cart.restaurantId = "R001";
  u.cart.items = [{ dishId: "D0001", quantity: 2 }];
  u.cart.version = 3;
  u.orderSeq = 1007;

  const order = {
    id: "ORD-1007",
    userId,
    confirmationId: "CONF-ABCDEF123456",
    restaurantId: "R001",
    restaurantName: "Testaurant",
    items: [{ dishId: "D0001", name: "Masala Dosa", quantity: 1, unitPricePaise: 34300, lineTotalPaise: 34300 }],
    totalPaise: 34300,
    etaMinutes: 30,
    address: "Churchgate",
    city: "Mumbai",
    status: "preparing",
    createdAt: 1000,
    placedAt: 1000,
    updatedAt: 2000,
    timeline: [
      { status: "placed", at: 1000 },
      { status: "accepted", at: 1500 },
      { status: "preparing", at: 2000 },
    ],
  } as unknown as Order;
  u.orders.set(order.id, order);

  const conf = {
    id: "CONF-ABCDEF123456",
    userId,
    cartVersion: 3,
    restaurantId: "R001",
    restaurantName: "Testaurant",
    items: [],
    totalPaise: 68600,
    etaMinutes: 30,
    address: "Churchgate",
    city: "Mumbai",
    createdAt: 1000,
    expiresAt: 9_999_999_999,
    status: "pending",
    budgetExceeded: false,
    guard: { diet: "veg", allergens: ["peanut"] },
  } as unknown as Confirmation;
  u.confirmations.set(conf.id, conf);

  const b = new Store({ confirmationTtlMs: 600_000, timeScale: 1 });
  b.loadState(JSON.parse(JSON.stringify(a.serializeState())));

  const restored = b.user(userId);
  assert.equal(restored.profile.diet, "veg");
  assert.deepEqual(restored.profile.allergens, ["peanut"]);
  assert.equal(restored.cart.version, 3);
  assert.deepEqual(restored.cart.items, [{ dishId: "D0001", quantity: 2 }]);
  assert.equal(restored.orderSeq, 1007);
  assert.equal(restored.orders.get("ORD-1007")?.status, "preparing");
  assert.equal(restored.orders.get("ORD-1007")?.timeline.length, 3);
  assert.equal(restored.confirmations.get("CONF-ABCDEF123456")?.totalPaise, 68600);
  // eval tokens are intentionally not persisted
  assert.equal(b.resolveEvalToken("tg_whatever"), undefined);
});
