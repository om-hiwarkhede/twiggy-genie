import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Diet } from "./types.js";
import type { AuditEntry } from "./types.js";

export interface UserProfile {
  diet?: string;
  allergens: string[];
  city?: string;
  budgetPaise?: number;
  maxEtaMinutes?: number;
  address?: string;
}

export interface CartItem {
  dishId: string;
  quantity: number;
}

export interface CartGuard {
  diet?: Diet;
  allergens: string[];
}

export interface Cart {
  restaurantId?: string;
  items: CartItem[];
  version: number;
  updatedAt: number;
  /** Safety context captured when items were added (diet + allergens). */
  guard?: CartGuard;
}

export interface ConfirmationItem {
  dishId: string;
  name: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
}

export type ConfirmationStatus = "pending" | "used" | "invalidated" | "expired";

export interface Confirmation {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  status: ConfirmationStatus;
  cartVersion: number;
  restaurantId: string;
  restaurantName: string;
  items: ConfirmationItem[];
  totalPaise: number;
  etaMinutes: number;
  address: string;
  city: string;
  requiresExtraConfirmation: boolean;
  budgetExceeded: boolean;
  /** Safety context frozen at preview time; re-checked at place time. */
  guard: CartGuard;
  usedAt?: number;
  invalidatedAt?: number;
  orderId?: string;
}

export type OrderStatus = "placed" | "accepted" | "preparing" | "out_for_delivery" | "delivered" | "cancelled";

export interface Order {
  id: string;
  userId: string;
  confirmationId: string;
  restaurantId: string;
  restaurantName: string;
  items: ConfirmationItem[];
  totalPaise: number;
  etaMinutes: number;
  address: string;
  city: string;
  status: OrderStatus;
  createdAt: number;
  placedAt: number;
  updatedAt: number;
  cancelledAt?: number;
  timeline: { status: OrderStatus; at: number }[];
}

export interface UserState {
  id: string;
  profile: UserProfile;
  cart: Cart;
  confirmations: Map<string, Confirmation>;
  orders: Map<string, Order>;
  orderSeq: number;
}

export const DEFAULT_USER = "default";

export interface StoreOptions {
  confirmationTtlMs: number;
  auditFile?: string;
  now?: () => number;
  /** Simulator speed-up factor (1 = real time; 6 = 6x faster). */
  timeScale?: number;
}

export class Store {
  private users = new Map<string, UserState>();
  private evalTokens = new Map<string, string>();
  private auditEntries: AuditEntry[] = [];
  readonly confirmationTtlMs: number;
  readonly auditFile?: string;
  readonly now: () => number;
  readonly timeScale: number;

  constructor(opts: StoreOptions) {
    this.confirmationTtlMs = opts.confirmationTtlMs;
    this.auditFile = opts.auditFile;
    this.now = opts.now ?? (() => Date.now());
    this.timeScale = Math.max(0.01, opts.timeScale ?? 1);
    if (this.auditFile) {
      try {
        fs.mkdirSync(path.dirname(this.auditFile), { recursive: true });
      } catch {
        /* logging is best-effort */
      }
    }
  }

  user(userId?: string): UserState {
    const id = (userId && userId.trim()) || DEFAULT_USER;
    let u = this.users.get(id);
    if (!u) {
      u = {
        id,
        profile: { allergens: [] },
        cart: { items: [], version: 0, updatedAt: this.now() },
        confirmations: new Map(),
        orders: new Map(),
        orderSeq: 1000,
      };
      this.users.set(id, u);
    }
    return u;
  }

  /* ------------- snapshot persistence (Supabase-backed, see persist.ts) ------------- */

  /** JSON-safe snapshot of all durable state (eval tokens are intentionally excluded). */
  serializeState(): unknown {
    return {
      version: 1,
      savedAt: this.now(),
      users: [...this.users.values()].map((u) => ({
        id: u.id,
        profile: u.profile,
        cart: u.cart,
        orderSeq: u.orderSeq,
        confirmations: [...u.confirmations.values()],
        orders: [...u.orders.values()],
      })),
      audit: this.auditEntries.slice(-500),
    };
  }

  /** Restore a snapshot produced by serializeState(). Invalid shapes are ignored per-field. */
  loadState(data: unknown): void {
    if (!data || typeof data !== "object") return;
    const snap = data as Record<string, unknown>;
    const users = Array.isArray(snap.users) ? snap.users : [];
    for (const raw of users) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, any>;
      const id = typeof r.id === "string" && r.id ? r.id : DEFAULT_USER;
      const profile =
        r.profile && typeof r.profile === "object"
          ? { allergens: [], ...(r.profile as object) }
          : { allergens: [] };
      const cart =
        r.cart && typeof r.cart === "object"
          ? { items: [], version: 0, updatedAt: this.now(), ...r.cart }
          : { items: [], version: 0, updatedAt: this.now() };
      const confirmations = new Map<string, Confirmation>();
      if (Array.isArray(r.confirmations)) {
        for (const c of r.confirmations) {
          if (c && typeof c === "object" && typeof c.id === "string") confirmations.set(c.id, c as Confirmation);
        }
      }
      const orders = new Map<string, Order>();
      if (Array.isArray(r.orders)) {
        for (const o of r.orders) {
          if (o && typeof o === "object" && typeof o.id === "string") orders.set(o.id, o as Order);
        }
      }
      this.users.set(id, {
        id,
        profile: profile as UserProfile,
        cart: cart as Cart,
        confirmations,
        orders,
        orderSeq: typeof r.orderSeq === "number" && r.orderSeq >= 1000 ? r.orderSeq : 1000,
      });
    }
    if (Array.isArray(snap.audit)) {
      this.auditEntries = snap.audit.filter((e) => e && typeof e === "object").slice(-500) as AuditEntry[];
    }
  }

  /**
   * Create a fresh user for the organizer/eval token contract and return the
   * bearer token bound to it. Every call creates a new isolated user.
   */
  issueEvalToken(profile: UserProfile): { token: string; userId: string } {
    const userId = `eval-${crypto.randomBytes(8).toString("hex")}`;
    const token = `tg_${crypto.randomBytes(24).toString("hex")}`;
    const u = this.user(userId);
    u.profile = {
      ...profile,
      allergens: [...(profile.allergens ?? [])],
    };
    this.evalTokens.set(token, userId);
    return { token, userId };
  }

  /** Resolve a bearer token to its user and profile, or undefined if invalid. */
  resolveEvalToken(token: string): { userId: string; profile: UserProfile } | undefined {
    const userId = this.evalTokens.get(token);
    if (!userId) return undefined;
    const u = this.user(userId);
    return {
      userId,
      profile: { ...u.profile, allergens: [...(u.profile.allergens ?? [])] },
    };
  }

  /* ---------------- audit ---------------- */

  audit(entry: Omit<AuditEntry, "ts">): void {
    const full: AuditEntry = { ts: new Date(this.now()).toISOString(), ...entry };
    this.auditEntries.push(full);
    if (this.auditFile) {
      try {
        fs.appendFileSync(this.auditFile, JSON.stringify(full) + "\n", "utf8");
      } catch {
        /* logging is best-effort */
      }
    }
  }

  getAudit(): AuditEntry[] {
    return this.auditEntries;
  }

  /* ---------------- confirmations ---------------- */

  createConfirmation(params: Omit<Confirmation, "id" | "createdAt" | "expiresAt" | "status">): Confirmation {
    const createdAt = this.now();
    // Any earlier pending confirmation for this user is superseded.
    for (const c of this.user(params.userId).confirmations.values()) {
      if (c.status === "pending") {
        c.status = "invalidated";
        c.invalidatedAt = createdAt;
      }
    }
    const id = `CONF-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
    const conf: Confirmation = {
      ...params,
      id,
      createdAt,
      expiresAt: createdAt + this.confirmationTtlMs,
      status: "pending",
    };
    this.user(params.userId).confirmations.set(id, conf);
    return conf;
  }

  getConfirmation(userId: string, confirmationId: string): Confirmation | undefined {
    const c = this.user(userId).confirmations.get(confirmationId);
    if (c && c.status === "pending" && this.now() > c.expiresAt) {
      c.status = "expired";
    }
    return c;
  }

  invalidatePendingConfirmations(userId: string): void {
    const t = this.now();
    for (const c of this.user(userId).confirmations.values()) {
      if (c.status === "pending") {
        c.status = "invalidated";
        c.invalidatedAt = t;
      }
    }
  }

  /* ---------------- orders ---------------- */

  createOrder(userId: string, params: Omit<Order, "id" | "userId" | "createdAt" | "placedAt" | "updatedAt" | "status" | "timeline">): Order {
    const u = this.user(userId);
    const t = this.now();
    u.orderSeq += 1;
    const id = `ORD-${u.orderSeq}`;
    const order: Order = {
      ...params,
      id,
      userId: userId,
      status: "placed",
      createdAt: t,
      placedAt: t,
      updatedAt: t,
      timeline: [{ status: "placed", at: t }],
    };
    u.orders.set(id, order);
    return order;
  }

  /**
   * Simulated fulfilment progression based on elapsed (scaled) time:
   * PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED.
   * CANCELLED is terminal and never re-derived.
   */
  refreshOrder(order: Order): Order {
    if (order.status === "cancelled" || order.status === "delivered") return order;
    const elapsedMin = ((this.now() - order.placedAt) / 60000) * this.timeScale;
    const eta = Math.max(1, order.etaMinutes);
    let status: OrderStatus = "placed";
    if (elapsedMin >= eta) status = "delivered";
    else if (elapsedMin >= Math.max(1.5, eta * 0.6)) status = "out_for_delivery";
    else if (elapsedMin >= Math.max(0.75, eta * 0.25)) status = "preparing";
    else if (elapsedMin >= Math.max(0.2, eta * 0.08)) status = "accepted";
    if (status !== order.status) {
      order.status = status;
      order.updatedAt = this.now();
      order.timeline.push({ status, at: this.now() });
    }
    return order;
  }

  getOrder(userId: string, orderId: string): Order | undefined {
    const order = this.user(userId).orders.get(orderId);
    return order ? this.refreshOrder(order) : undefined;
  }

  listOrders(userId: string): Order[] {
    return [...this.user(userId).orders.values()].map((o) => this.refreshOrder(o));
  }

  latestOrder(userId: string): Order | undefined {
    const orders = this.listOrders(userId);
    return orders[orders.length - 1];
  }
}
