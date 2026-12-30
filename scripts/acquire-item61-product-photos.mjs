import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const workDir = path.join(root, ".tmp-item61-photos");
const rawDir = path.join(workDir, "raw");
const reportPath = path.join(workDir, "candidates.json");
const ua = "SylviaEatery-Item61/1.0 (local demonstration photograph sourcing; educational)";

const catalog = [
  { name: "Kopiko Black 30g", slug: "kopiko-black-30g", queries: ["Kopiko Black 30g", "Kopiko Black 3 in 1"], commons: ["Kopiko"], must: ["kopiko"], reject: ["lucky day"] },
  { name: "C2 Green Tea 500ml", slug: "c2-green-tea-500ml", queries: ["C2 Green Tea 500ml", "C2 apple green tea"], commons: ["C2 green tea", "Trà xanh C2"], must: ["c2"], reject: ["solo"] },
  { name: "Bear Brand Adult Plus 33g", slug: "bear-brand-adult-plus-33g", queries: ["Bear Brand Adult Plus", "Bear Brand powdered milk 33g"], commons: ["Bear Brand Nestle Philippines"], must: ["bear brand"], reject: ["daihatsu", "advert"] },
  { name: "Royal Tru-Orange 500ml", slug: "royal-tru-orange-500ml", queries: ["Royal Tru-Orange", "Royal Tru Orange 500ml"], commons: ["Royal Tru-Orange"], must: ["royal"], reject: ["crown"] },
  { name: "Lucky Me Pancit Canton Original", slug: "lucky-me-original", queries: ["Lucky Me Pancit Canton Original", "Lucky Me Pancit Canton"], commons: ["Lucky Me Pancit Canton"], must: ["lucky me", "pancit"], reject: ["cup noodles", "mami"] },
  { name: "Payless Instant Mami Beef", slug: "payless-mami-beef", queries: ["Payless Instant Mami Beef", "Payless Mami"], commons: ["Payless Instant Mami"], must: ["payless"], reject: ["shoe"] },
  { name: "Argentina Corned Beef 150g", slug: "argentina-corned-beef-150g", queries: ["Argentina Corned Beef 150g", "Argentina Corned Beef"], commons: ["Argentina Corned Beef"], must: ["argentina", "corned"], reject: ["meat loaf", "meatloaf"] },
  { name: "Mega Sardines in Tomato Sauce 155g", slug: "mega-sardines-155g", queries: ["Mega Sardines Tomato Sauce", "Mega sardines 155g"], commons: ["Mega Sardines"], must: ["mega", "sardine"], reject: [] },
  { name: "555 Sardines Spanish Style 155g", slug: "555-spanish-155g", queries: ["555 Sardines Spanish Style", "555 Spanish sardines"], commons: ["555 Sardines"], must: ["555"], reject: ["sardines in tomato"] },
  { name: "Piattos Cheese 40g", slug: "piattos-cheese-40g", queries: ["Piattos Cheese", "Piattos Jack n Jill"], commons: ["Piattos"], must: ["piattos"], reject: ["sour cream", "barbecue"] },
  { name: "Skyflakes Crackers 25g", slug: "skyflakes-25g", queries: ["Skyflakes Crackers", "Sky Flakes 25g"], commons: ["SkyFlakes Crackers"], must: ["skyflake", "sky flake"], reject: ["garlic", "onion"] },
  { name: "Magic Flakes 28g", slug: "magic-flakes-28g", queries: ["Magic Flakes crackers", "Magic Flakes 28g"], commons: ["Magic Flakes"], must: ["magic flake"], reject: [] },
  { name: "Silver Swan Soy Sauce 1L", slug: "silver-swan-1l", queries: ["Silver Swan Soy Sauce", "Silver Swan 1L"], commons: ["Silver Swan soy sauce"], must: ["silver swan"], reject: [] },
  { name: "Datu Puti Vinegar 1L", slug: "datu-puti-vinegar-1l", queries: ["Datu Puti Vinegar", "Datu Puti Sukang Maasim"], commons: ["Datu Puti vinegar"], must: ["datu puti"], reject: ["soy sauce"] },
  { name: "Sinandomeng rice 1kg", slug: "sinandomeng-rice-1kg", queries: ["Sinandomeng rice", "Sinandomeng 1kg"], commons: ["Sinandomeng rice"], must: ["sinandomeng"], reject: [] },
  { name: "Golden Fiesta cooking oil 1L", slug: "golden-fiesta-oil-1l", queries: ["Golden Fiesta cooking oil", "Golden Fiesta 1L"], commons: ["Golden Fiesta cooking oil"], must: ["golden fiesta"], reject: [] },
  { name: "Nissin Cup Noodles Seafood 40g", slug: "nissin-cup-noodles-seafood-40g", queries: ["Nissin Cup Noodles Seafood", "Nissin Cup Noodles Philippines"], commons: ["Nissin Cup Noodles"], must: ["nissin", "cup"], reject: ["lucky me"] },
  { name: "UFC Banana Catsup 320g", slug: "ufc-banana-catsup-320g", queries: ["UFC Banana Catsup", "UFC Banana Ketchup"], commons: ["UFC Catsup"], must: ["ufc"], reject: ["jufran"] },
  { name: "Alaska Evaporada 370ml", slug: "alaska-evaporada-370ml", queries: ["Alaska Evaporada", "Alaska evaporated milk"], commons: ["Alaska Evaporada"], must: ["alaska"], reject: ["condensed"] },
  { name: "Century Tuna Flakes 155g", slug: "century-tuna-flakes-155g", queries: ["Century Tuna Flakes 155g", "Century Tuna Flakes"], commons: ["Century Tuna"], must: ["century", "tuna"], reject: ["hot and spicy", "afritada"] },
];

const permitted = /cc0|public domain|cc[- ]by(?:[- ]sa)?(?:[- ]\d(?:\.\d)?)?|creative commons attribution/i;
const blocked = /fair use|non[- ]free|all rights reserved|copyrighted,? all rights/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, tries = 2) {
  let last = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { "user-agent": ua, accept: "application/json" } });
      if (response.status === 429 || response.status >= 500) {
        last = new Error(`HTTP ${response.status}`);
        await sleep(800 * (attempt + 1));
        continue;
      }
      if (!response.ok) return null;
      return await response.json();
    } catch (error) {
      last = error;
      await sleep(800 * (attempt + 1));
    }
  }
  if (last) console.warn(`fetch failed ${url}: ${last.message ?? last}`);
  return null;
}

async function download(url, dest) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { "user-agent": ua } });
      if (!response.ok) {
        await sleep(500);
        continue;
      }
      const type = response.headers.get("content-type") ?? "";
      if (!type.startsWith("image/")) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length < 2000) return null;
      writeFileSync(dest, bytes);
      return { bytes: bytes.length, type };
    } catch {
      await sleep(500);
    }
  }
  return null;
}

function haystack(parts) {
  return parts.filter(Boolean).join(" ").toLowerCase();
}

function matchesProduct(item, text) {
  const hay = text.toLowerCase();
  if (item.reject.some((word) => hay.includes(word))) return false;
  return item.must.every((word) => hay.includes(word));
}

function licenseOk(license) {
  if (!license) return false;
  if (blocked.test(license)) return false;
  return permitted.test(license);
}

async function searchOff(query) {
  const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=8`;
  const body = await fetchJson(url);
  return body?.products ?? [];
}

function offImage(product) {
  return product.image_front_url || product.image_url || null;
}

async function searchCommons(query) {
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrnamespace=6&gsrlimit=6&prop=imageinfo&iiprop=url|mime|size|extmetadata&format=json`;
  const body = await fetchJson(url);
  if (!body?.query?.pages) return [];
  return Object.values(body.query.pages).map((page) => {
    const info = page.imageinfo?.[0] ?? {};
    const meta = info.extmetadata ?? {};
    return {
      title: page.title,
      url: info.url,
      mime: info.mime,
      width: info.width,
      height: info.height,
      license: meta.LicenseShortName?.value || meta.License?.value || "",
      artist: (meta.Artist?.value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
      description: (meta.ImageDescription?.value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    };
  }).filter((row) => row.url && /^image\//.test(row.mime ?? ""));
}

mkdirSync(rawDir, { recursive: true });
const report = [];

for (const item of catalog) {
  const candidates = [];
  for (const query of item.queries) {
    const products = await searchOff(query);
    for (const product of products) {
      const image = offImage(product);
      const text = haystack([product.product_name, product.brands, product.quantity, product.generic_name]);
      if (!image || !matchesProduct(item, text)) continue;
      candidates.push({
        source: "openfoodfacts",
        title: product.product_name || item.name,
        url: image,
        page: `https://world.openfoodfacts.org/product/${product.code}`,
        license: "CC BY-SA 4.0",
        attribution: "Open Food Facts contributors",
        quantity: product.quantity || "",
        text,
      });
    }
    await sleep(250);
  }
  for (const query of item.commons) {
    const files = await searchCommons(query);
    for (const file of files) {
      const text = haystack([file.title, file.description]);
      if (!matchesProduct(item, text) || !licenseOk(file.license)) continue;
      candidates.push({
        source: "wikimedia",
        title: file.title,
        url: file.url,
        page: `https://commons.wikimedia.org/wiki/${encodeURIComponent(file.title.replace(/ /g, "_"))}`,
        license: file.license,
        attribution: file.artist || "Wikimedia Commons contributor",
        quantity: "",
        text,
      });
    }
    await sleep(400);
  }

  const unique = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    unique.push(candidate);
  }

  const saved = [];
  for (const [index, candidate] of unique.slice(0, 4).entries()) {
    const ext = candidate.url.toLowerCase().includes(".png") ? "png" : candidate.url.toLowerCase().includes(".webp") ? "webp" : "jpg";
    const filename = `${item.slug}-${candidate.source}-${index + 1}.${ext}`;
    const dest = path.join(rawDir, filename);
    const result = existsSync(dest) ? { bytes: readFileSync(dest).length, type: "cached" } : await download(candidate.url, dest);
    if (!result) continue;
    saved.push({ ...candidate, filename, bytes: result.bytes });
  }

  report.push({ name: item.name, slug: item.slug, found: saved.length, candidates: saved });
  console.log(`${item.name}: ${saved.length} licensed candidate(s)`);
}

writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`Wrote ${reportPath}`);
