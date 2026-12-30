import { spawnSync } from "node:child_process";
import { assertLocalUrl, localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const DEMO_MARK = "Item 6 demonstration dataset";
const ADMIN_EMAIL = process.env.SYLVIA_ITEM6_DEMO_EMAIL ?? "item6-admin@example.test";

const catalog = [
  { name: "Kopiko Black 30g", category: "Beverages", price: 800, unit: "piece", quantity: 12, restock: 6 },
  { name: "C2 Green Tea 500ml", category: "Beverages", price: 2000, unit: "piece", quantity: 3, restock: 6, expiryDays: 0 },
  { name: "Bear Brand Adult Plus 33g", category: "Beverages", price: 1200, unit: "piece", quantity: 10, restock: 4 },
  { name: "Royal Tru-Orange 500ml", category: "Beverages", price: 1800, unit: "piece", quantity: 6, restock: 4 },
  { name: "Lucky Me Pancit Canton Original", category: "Instant noodles", price: 1500, unit: "piece", quantity: 4, restock: 8 },
  { name: "Payless Instant Mami Beef", category: "Instant noodles", price: 1200, unit: "piece", quantity: 0, restock: 6 },
  { name: "Argentina Corned Beef 150g", category: "Canned goods", price: 3200, unit: "piece", quantity: 0, restock: 4 },
  { name: "Mega Sardines in Tomato Sauce 155g", category: "Canned goods", price: 2200, unit: "piece", quantity: 5, restock: 4 },
  { name: "555 Sardines Spanish Style 155g", category: "Canned goods", price: 1800, unit: "piece", quantity: 9, restock: 4 },
  { name: "Piattos Cheese 40g", category: "Snacks", price: 1800, unit: "piece", quantity: 7, restock: 4 },
  { name: "Skyflakes Crackers 25g", category: "Snacks", price: 800, unit: "piece", quantity: 14, restock: 6 },
  { name: "Magic Flakes 28g", category: "Snacks", price: null, unit: "piece", quantity: null, restock: null },
  { name: "Silver Swan Soy Sauce 1L", category: "Condiments", price: 4500, unit: "piece", quantity: null, restock: 2 },
  { name: "Datu Puti Vinegar 1L", category: "Condiments", price: 2800, unit: "piece", quantity: 2, restock: 3 },
  { name: "Sinandomeng rice 1kg", category: "Cooking ingredients", price: null, unit: "gram", quantity: 8000, restock: 2000 },
  { name: "Golden Fiesta cooking oil 1L", category: "Cooking ingredients", price: 9500, unit: "milliliter", quantity: 1000, restock: 2000 },
  { name: "Nissin Cup Noodles Seafood 40g", category: "Instant noodles", price: 2800, unit: "piece", quantity: 8, restock: 4 },
  { name: "UFC Banana Catsup 320g", category: "Condiments", price: 3500, unit: "piece", quantity: 5, restock: 3 },
  { name: "Alaska Evaporada 370ml", category: "Cooking ingredients", price: 4200, unit: "piece", quantity: 2, restock: 4 },
  { name: "Century Tuna Flakes 155g", category: "Canned goods", price: 3800, unit: "piece", quantity: null, restock: 4 },
];

function statusEnv() {
  const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running.");
  return localApiFromStatus(parseEnvText(status.stdout));
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runSql(sql) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", process.env.SYLVIA_SUPABASE_DB_CONTAINER ?? "supabase_db_sylvias-eatery", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { encoding: "utf8", input: sql },
  );
  if ((result.status ?? 1) !== 0) {
    throw new Error(result.stderr || result.stdout || "Local demonstration SQL failed.");
  }
  return result.stdout;
}

async function signIn(apiUrl, anonKey, password) {
  const response = await fetch(`${apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password }),
  });
  const body = await response.json();
  if (!response.ok || !body.access_token) throw new Error("The demonstration administrator could not sign in.");
  return body.access_token;
}

async function createProduct(apiUrl, anonKey, token, item) {
  const response = await fetch(`${apiUrl}/rest/v1/rpc/admin_create_product`, {
    method: "POST",
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      p_name: item.name,
      p_category: item.category,
      p_review_note: DEMO_MARK,
      p_price_centavos: item.price,
      p_confirm_zero: false,
      p_base_unit: item.unit,
    }),
  });
  const body = await response.json();
  if (!response.ok || !body?.ok) throw new Error(body?.error || `Could not create ${item.name}.`);
  return body.id;
}

const local = statusEnv();
assertLocalUrl(local.apiUrl, "Demonstration seed");
if (!/127\.0\.0\.1|localhost/.test(local.apiUrl)) {
  throw new Error("Demonstration seed refused a non-local host.");
}
const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("Set SYLVIA_PROVISION_PASSWORD for the local demonstration administrator.");

const existingRows = runSql(`select id::text || E'\\t' || name from public.products where review_note = ${sqlLiteral(DEMO_MARK)} or name in (${catalog.map((item) => sqlLiteral(item.name)).join(", ")});`);
const existingByName = new Map();
for (const line of existingRows.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed === "id" || trimmed.startsWith("-") || trimmed.startsWith("(")) continue;
  const tab = trimmed.indexOf("\t");
  if (tab === -1) continue;
  existingByName.set(trimmed.slice(tab + 1), trimmed.slice(0, tab));
}

const token = await signIn(local.apiUrl, local.anonKey, password);
const created = [];
for (const item of catalog) {
  const existingId = existingByName.get(item.name);
  if (existingId) {
    created.push({ ...item, id: existingId, existed: true });
    continue;
  }
  const id = await createProduct(local.apiUrl, local.anonKey, token, item);
  created.push({ ...item, id, existed: false });
}

const statements = ["begin;", "select set_config('app.stock_write', 'on', true);"];
for (const item of created) {
  if (!item.existed && item.quantity !== null) {
    statements.push(`
    update public.stock_balances
      set quantity = ${item.quantity}, has_baseline = true, inventory_revision = inventory_revision + 1
      where product_id = ${sqlLiteral(item.id)};
    insert into public.stock_batches (product_id, quantity, expires_on)
      values (
        ${sqlLiteral(item.id)},
        ${item.quantity},
        ${item.expiryDays === undefined ? "null" : `(timezone('Asia/Manila', now()))::date + ${item.expiryDays}`}
      );
    insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, affects_balance)
      values (${sqlLiteral(item.id)}, gen_random_uuid(), 'stock_opening', ${item.quantity}, 'set', ${sqlLiteral(DEMO_MARK)}, true);
    `);
  }
  if (item.restock !== null) {
    statements.push(`
      insert into public.restock_lines (product_id, target_quantity)
        values (${sqlLiteral(item.id)}, ${item.restock})
        on conflict (product_id) do update set target_quantity = excluded.target_quantity, updated_at = now();
    `);
  }
}
statements.push("commit;");
runSql(statements.join("\n"));
const added = created.filter((item) => !item.existed).length;
console.log(added === 0
  ? `The isolated demonstration catalog already has ${created.length} named products. Ordinary production installs are not seeded.`
  : `Initialized ${added} missing demonstration products. The catalog now names ${created.length} products. Ordinary production installs are not seeded.`);
