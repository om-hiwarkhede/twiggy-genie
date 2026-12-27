import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import type { CatalogSnapshot, Dish, Restaurant } from "./types.js";

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function buildSnapshot(restaurants: Restaurant[], dishes: Dish[]): CatalogSnapshot {
  const groups: Record<string, Restaurant[]> = {};
  for (const r of restaurants) (groups[r.city] ??= []).push(r);

  const cityCenters: Record<string, { lat: number; lng: number }> = {};
  for (const [city, list] of Object.entries(groups)) {
    cityCenters[city] = {
      lat: list.reduce((s, r) => s + r.lat, 0) / list.length,
      lng: list.reduce((s, r) => s + r.lng, 0) / list.length,
    };
  }

  const restaurantById: Record<string, Restaurant> = {};
  const cityByRestaurant: Record<string, string> = {};
  for (const r of restaurants) {
    restaurantById[r.id] = r;
    cityByRestaurant[r.id] = r.city;
  }
  const dishById: Record<string, Dish> = {};
  for (const d of dishes) {
    dishById[d.id] = d;
    // defensive: allergens must be a list
    if (!Array.isArray(d.allergens)) (d as Dish).allergens = [];
  }

  return { restaurants, dishes, cityCenters, cityByRestaurant, restaurantById, dishById };
}

function loadCatalogFromJson(): CatalogSnapshot {
  const restaurants = readJson<Restaurant[]>(path.join(config.dataDir, "restaurants.json"));
  const dishes = readJson<Dish[]>(path.join(config.dataDir, "dishes.json"));
  return buildSnapshot(restaurants, dishes);
}

/** Active catalogue. Starts as the bundled JSON dataset; initCatalogFromSupabase() replaces it. */
export let catalog: CatalogSnapshot = loadCatalogFromJson();

async function fetchTable<T>(table: string, key: string): Promise<T[]> {
  const page = 1000;
  const out: T[] = [];
  for (let offset = 0; ; offset += page) {
    const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${table}?select=*&order=id.asc&limit=${page}&offset=${offset}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`${table} HTTP ${res.status}`);
    const rows = (await res.json()) as T[];
    out.push(...rows);
    if (rows.length < page) break;
  }
  return out;
}

/**
 * Load restaurants + dishes from Supabase (`public.restaurants` / `public.dishes`,
 * seeded by scripts/seed-catalog.mjs) and swap them in as the active catalogue.
 * Falls back to the bundled JSON dataset on any failure — the server must
 * never fail to boot because the catalogue fetch hiccuped.
 */
export async function initCatalogFromSupabase(): Promise<boolean> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) {
    console.error("[catalog] SUPABASE_URL/ANON_KEY not set; using bundled JSON catalogue");
    return false;
  }
  try {
    const [rawRestaurants, rawDishes] = await Promise.all([
      fetchTable<Record<string, any>>("restaurants", key),
      fetchTable<Record<string, any>>("dishes", key),
    ]);
    if (rawRestaurants.length < 100 || rawDishes.length < 1000) {
      console.error(`[catalog] Supabase catalogue looks incomplete (restaurants=${rawRestaurants.length}, dishes=${rawDishes.length}); keeping JSON catalogue`);
      return false;
    }
    const restaurants: Restaurant[] = rawRestaurants.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      city: String(r.city),
      cuisine: String(r.cuisine),
      description: String(r.description ?? ""),
      lat: Number(r.lat),
      lng: Number(r.lng),
      rating: Number(r.rating),
      open_hours: String(r.open_hours ?? ""),
      is_open: Boolean(r.is_open),
      price_band: Number(r.price_band),
    }));
    const dishes: Dish[] = rawDishes.map((d) => ({
      id: String(d.id),
      restaurant_id: String(d.restaurant_id),
      name: String(d.name),
      veg_type: d.veg_type,
      jain_friendly: Boolean(d.jain_friendly),
      spice_level: Number(d.spice_level),
      allergens: Array.isArray(d.allergens) ? d.allergens.map(String) : [],
      price: Number(d.price),
      prep_minutes: Number(d.prep_minutes),
      rating: Number(d.rating),
    }));
    catalog = buildSnapshot(restaurants, dishes);
    console.error(`[catalog] loaded ${restaurants.length} restaurants + ${dishes.length} dishes from Supabase`);
    return true;
  } catch (err) {
    console.error("[catalog] Supabase load failed; keeping JSON catalogue:", err instanceof Error ? err.message : String(err));
    return false;
  }
}
