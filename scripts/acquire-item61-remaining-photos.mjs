import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const workDir = path.join(root, ".tmp-item61-photos");
const rawDir = path.join(workDir, "remaining");
const reportPath = path.join(workDir, "remaining-candidates.json");
const ua = "SylviaEatery-Item61/1.0 (local demonstration photograph sourcing; educational)";

const offCodes = [
  { name: "Bear Brand Adult Plus 33g", slug: "bear-brand-adult-plus-33g", code: "4800361396677" },
  { name: "Bear Brand Adult Plus 33g", slug: "bear-brand-adult-plus-33g-alt", code: "09033498" },
  { name: "Payless Instant Mami Beef", slug: "payless-mami-beef", code: "4800016553332" },
  { name: "Alaska Evaporada 370ml", slug: "alaska-evaporada-360ml", code: "4800575140370" },
  { name: "Alaska Evaporada 370ml", slug: "alaska-classic-evaporated-360ml", code: "4800575110373" },
  { name: "UFC Banana Catsup 320g", slug: "ufc-banana-catsup-320g", code: "0014285002253" },
  { name: "UFC Banana Catsup 320g", slug: "ufc-banana-ketchup", code: "0004125003656" },
  { name: "UFC Banana Catsup 320g", slug: "ufc-catsup-200g", code: "0014285003656" },
  { name: "Golden Fiesta cooking oil 1L", slug: "golden-fiesta-oil", code: "4801668601235" },
  { name: "C2 Green Tea 500ml", slug: "c2-peach", code: "4800016052156" },
  { name: "Royal Tru-Orange 500ml", slug: "royal-tru-orange-unspecified", code: "4301481120109" },
];

const commonsFiles = [
  { name: "C2 Green Tea 500ml", slug: "c2-tra-xanh", title: "File:Trà xanh C2.png" },
  { name: "C2 Green Tea 500ml", slug: "c2-empty-bottle", title: "File:Empty C2 Bottle.jpg" },
  { name: "Royal Tru-Orange 500ml", slug: "royal-tru-orange-threeb", title: "File:Royal Tru Orange threeB.jpg" },
  { name: "Royal Tru-Orange 500ml", slug: "royal-trua", title: "File:Royal TruA.jpg" },
  { name: "Skyflakes Crackers 25g", slug: "skyflakes-cracker", title: "File:Skyflakes cracker.JPG" },
  { name: "Skyflakes Crackers 25g", slug: "skyflakes-garlic", title: "File:SkyFlakes Crackers - Garlic flavor.jpg" },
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

function licenseOk(license) {
  if (!license) return false;
  if (blocked.test(license)) return false;
  return permitted.test(license);
}

function extFor(url, mime = "") {
  if (mime.includes("png") || url.toLowerCase().includes(".png")) return "png";
  if (mime.includes("webp") || url.toLowerCase().includes(".webp")) return "webp";
  return "jpg";
}

mkdirSync(rawDir, { recursive: true });
const report = [];

for (const item of offCodes) {
  const body = await fetchJson(`https://world.openfoodfacts.org/api/v2/product/${item.code}.json`);
  const product = body?.product;
  const images = [];
  if (product?.image_front_url) images.push({ key: "front", url: product.image_front_url });
  if (product?.image_url && product.image_url !== product.image_front_url) images.push({ key: "main", url: product.image_url });
  const selected = product?.selected_images?.front?.display;
  if (selected) {
    for (const [lang, url] of Object.entries(selected)) {
      if (url && !images.some((row) => row.url === url)) images.push({ key: `front-${lang}`, url });
    }
  }
  const saved = [];
  for (const [index, image] of images.slice(0, 3).entries()) {
    const filename = `${item.slug}-off-${index + 1}.${extFor(image.url)}`;
    const dest = path.join(rawDir, filename);
    const result = existsSync(dest) ? { bytes: readFileSync(dest).length, type: "cached" } : await download(image.url, dest);
    if (!result) continue;
    saved.push({
      source: "openfoodfacts",
      name: item.name,
      title: product?.product_name || item.slug,
      quantity: product?.quantity || "",
      url: image.url,
      page: `https://world.openfoodfacts.org/product/${item.code}`,
      license: "CC BY-SA 4.0",
      attribution: "Open Food Facts contributors",
      filename,
      bytes: result.bytes,
    });
  }
  report.push({ name: item.name, slug: item.slug, found: saved.length, candidates: saved });
  console.log(`${item.slug}: ${saved.length} OFF image(s)`);
  await sleep(250);
}

for (const item of commonsFiles) {
  const url = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(item.title)}&prop=imageinfo&iiprop=url|mime|size|extmetadata&format=json`;
  const body = await fetchJson(url);
  const page = body?.query?.pages ? Object.values(body.query.pages)[0] : null;
  const info = page?.imageinfo?.[0];
  const meta = info?.extmetadata ?? {};
  const license = meta.LicenseShortName?.value || meta.License?.value || "";
  const artist = (meta.Artist?.value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const saved = [];
  if (info?.url && licenseOk(license)) {
    const filename = `${item.slug}-commons.${extFor(info.url, info.mime ?? "")}`;
    const dest = path.join(rawDir, filename);
    const result = existsSync(dest) ? { bytes: readFileSync(dest).length, type: "cached" } : await download(info.url, dest);
    if (result) {
      saved.push({
        source: "wikimedia",
        name: item.name,
        title: item.title,
        url: info.url,
        page: `https://commons.wikimedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`,
        license,
        attribution: artist || "Wikimedia Commons contributor",
        filename,
        bytes: result.bytes,
      });
    }
  } else {
    console.log(`${item.slug}: skipped (${license || "no license"})`);
  }
  report.push({ name: item.name, slug: item.slug, found: saved.length, candidates: saved });
  console.log(`${item.slug}: ${saved.length} Commons image(s)`);
  await sleep(300);
}

writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`Wrote ${reportPath}`);
