import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const mappingPath = path.join(root, "public", "demo-products", "mapping.json");
const outPath = path.join(root, "src", "data", "demo-product-photos.ts");

if (!existsSync(mappingPath)) {
  throw new Error("public/demo-products/mapping.json is missing.");
}

const mapping = JSON.parse(readFileSync(mappingPath, "utf8"));
const photos = {};
for (const [name, file] of Object.entries(mapping)) {
  if (typeof file !== "string" || !file.trim()) continue;
  const filename = file.replace(/^\/demo-products\//, "");
  const asset = path.join(root, "public", "demo-products", filename);
  if (!existsSync(asset)) {
    console.warn(`Skipping ${name}: ${filename} is not in public/demo-products.`);
    continue;
  }
  photos[name] = `/demo-products/${filename}`;
}

writeFileSync(
  outPath,
  `const photos: Record<string, string> = ${JSON.stringify(photos, null, 2)};\n\nexport function demoProductPhoto(name: string): string | null {\n  return photos[name] ?? null;\n}\n`,
  "utf8",
);
console.log(`Mapped ${Object.keys(photos).length} demonstration photographs.`);
