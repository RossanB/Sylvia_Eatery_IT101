import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";

const outDir = path.join(process.cwd(), "public", "demo-products");
const sources = path.join(outDir, "SOURCES.txt");

const catalog = [
  { name: "Kopiko Black 30g", slug: "kopiko-black-30g", query: "Kopiko Black coffee candy Philippines" },
  { name: "C2 Green Tea 500ml", slug: "c2-green-tea-500ml", query: "C2 Green Tea 500ml bottle" },
  { name: "Bear Brand Adult Plus 33g", slug: "bear-brand-adult-plus-33g", query: "Bear Brand Adult Plus 33g" },
  { name: "Royal Tru-Orange 500ml", slug: "royal-tru-orange-500ml", query: "Royal Tru-Orange 500ml" },
  { name: "Lucky Me Pancit Canton Original", slug: "lucky-me-original", query: "Lucky Me Pancit Canton Original" },
  { name: "Payless Instant Mami Beef", slug: "payless-mami-beef", query: "Payless Instant Mami Beef" },
  { name: "Argentina Corned Beef 150g", slug: "argentina-corned-beef-150g", query: "Argentina Corned Beef 150g" },
  { name: "Mega Sardines in Tomato Sauce 155g", slug: "mega-sardines-155g", query: "Mega Sardines Tomato Sauce 155g" },
  { name: "555 Sardines Spanish Style 155g", slug: "555-spanish-155g", query: "555 Sardines Spanish Style 155g" },
  { name: "Piattos Cheese 40g", slug: "piattos-cheese-40g", query: "Piattos Cheese 40g" },
  { name: "Skyflakes Crackers 25g", slug: "skyflakes-25g", query: "Skyflakes Crackers 25g" },
  { name: "Magic Flakes 28g", slug: "magic-flakes-28g", query: "Magic Flakes crackers 28g" },
  { name: "Silver Swan Soy Sauce 1L", slug: "silver-swan-1l", query: "Silver Swan Soy Sauce 1L" },
  { name: "Datu Puti Vinegar 1L", slug: "datu-puti-vinegar-1l", query: "Datu Puti Vinegar 1L" },
  { name: "Sinandomeng rice 1kg", slug: "sinandomeng-rice-1kg", query: "Sinandomeng rice 1kg" },
  { name: "Golden Fiesta cooking oil 1L", slug: "golden-fiesta-oil-1l", query: "Golden Fiesta cooking oil 1L" },
];

function scoreProduct(item, target) {
  const hay = `${item.product_name ?? ""} ${item.brands ?? ""} ${item.quantity ?? ""}`.toLowerCase();
  const words = target.name.toLowerCase().split(/\s+/).filter((word) => word.length > 2);
  let score = 0;
  for (const word of words) if (hay.includes(word)) score += 2;
  if (item.quantity && target.name.toLowerCase().includes(String(item.quantity).toLowerCase())) score += 3;
  if (/philippines|filipino/i.test(hay)) score += 1;
  return score;
}

async function searchOff(query) {
  const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=10&countries_tags_en=philippines`;
  const response = await fetch(url, { headers: { "user-agent": "SylviaEatery-Item61/1.0 (local demo sourcing)" } });
  if (!response.ok) return [];
  const body = await response.json();
  return body.products ?? [];
}

function imageUrl(product) {
  return product.image_front_url || product.image_url || product.image_small_url || null;
}

mkdirSync(outDir, { recursive: true });
writeFileSync(sources, `Item 6.1 demonstration photograph sources\nFetched ${new Date().toISOString()}\nLicense: Open Food Facts images are CC BY-SA 4.0 where noted.\n\n`, "utf8");

const mapping = {};
const missing = [];

for (const item of catalog) {
  const candidates = await searchOff(item.query);
  const ranked = candidates
    .map((candidate) => ({ candidate, score: scoreProduct(candidate, item) }))
    .filter((row) => imageUrl(row.candidate))
    .sort((left, right) => right.score - left.score);
  const best = ranked[0];
  if (!best || best.score < 4) {
    missing.push(item.name);
    appendFileSync(sources, `MISSING\t${item.name}\tlow-confidence OFF match\n`);
    continue;
  }
  const image = imageUrl(best.candidate);
  const response = await fetch(image, { headers: { "user-agent": "SylviaEatery-Item61/1.0" } });
  if (!response.ok) {
    missing.push(item.name);
    appendFileSync(sources, `MISSING\t${item.name}\tdownload failed\n`);
    continue;
  }
  const type = response.headers.get("content-type") ?? "image/jpeg";
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
  const filename = `${item.slug}.${ext}`;
  const bytes = Buffer.from(await response.arrayBuffer());
  writeFileSync(path.join(outDir, filename), bytes);
  mapping[item.name] = `/demo-products/${filename}`;
  appendFileSync(
    sources,
    `${item.name}\t${filename}\t${best.candidate.code ?? "unknown"}\t${best.candidate.product_name ?? ""}\t${image}\tCC BY-SA 4.0 (Open Food Facts)\n`,
  );
}

const mapSource = `const photos: Record<string, string> = ${JSON.stringify(mapping, null, 2)};\n\nexport function demoProductPhoto(name: string): string | null {\n  return photos[name] ?? null;\n}\n`;
writeFileSync(path.join(process.cwd(), "src", "data", "demo-product-photos.ts"), mapSource, "utf8");
console.log(`Saved ${Object.keys(mapping).length} demonstration photographs.`);
if (missing.length) {
  console.log("Missing or low-confidence photographs:");
  for (const name of missing) console.log(`- ${name}`);
}