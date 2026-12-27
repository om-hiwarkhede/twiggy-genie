// Seed the Supabase catalogue tables (public.restaurants / public.dishes)
// from the brief's dataset JSON. Idempotent upserts in batches.
// Usage: node scripts/seed-catalog.mjs   (reads SUPABASE_URL + SUPABASE_ANON_KEY from .env)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const envText = fs.readFileSync(path.join(root, ".env"), "utf8");
const env = Object.fromEntries(
  envText.split(/\r?\n/).map((l) => l.match(/^([^#=]+)=(.*)$/)).filter(Boolean).map((m) => [m[1].trim(), m[2].trim()]),
);
const SUPABASE_URL = env.SUPABASE_URL;
const KEY = env.SUPABASE_ANON_KEY;
if (!SUPABASE_URL || !KEY) {
  console.error("SUPABASE_URL / SUPABASE_ANON_KEY missing in .env");
  process.exit(1);
}

const restaurants = JSON.parse(fs.readFileSync(path.join(root, "data", "restaurants.json"), "utf8"));
const dishes = JSON.parse(fs.readFileSync(path.join(root, "data", "dishes.json"), "utf8"));

async function upsert(table, rows, label) {
  const BATCH = 250;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=id`, {
      method: "POST",
      headers: {
        apikey: KEY,
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) {
      console.error(`${label} batch at ${i} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      process.exit(1);
    }
    console.log(`${label}: ${Math.min(i + BATCH, rows.length)}/${rows.length}`);
  }
}

await upsert("restaurants", restaurants, "restaurants");
await upsert("dishes", dishes, "dishes");
console.log(`SEEDED restaurants=${restaurants.length} dishes=${dishes.length}`);
