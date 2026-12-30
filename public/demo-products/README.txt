Item 6.1 local demonstration photographs

Drop owner-supplied PNG, WebP, or JPEG files in this folder.
Prefer transparent PNG or WebP cutouts of the complete pack.
Record the source, attribution, modification, and license in SOURCES.txt
before mapping a photograph. Do not bundle a photograph with unresolved
reuse permission.

Then add one line per product to mapping.json:

  "Exact product name": "filename.png"

The product name must match the catalog name exactly.
Do not key photographs by a shortened nickname.
Do not change catalog size or other product facts to match a photograph.

After editing mapping.json, run:

  node scripts/sync-demo-photo-map.mjs

Then rebuild the administrator APK.
Ordinary startup does not rewrite this folder.

Reusable acquisition and processing helpers:

  node scripts/acquire-item61-product-photos.mjs
  node scripts/acquire-item61-remaining-photos.mjs
  python scripts/process-item61-product-photos.py

Those helpers write working files under .tmp-item61-photos/.
Review every candidate visually before mapping it.
Do not map hands, shelves, watermarks, cropped packs, or the wrong variant.

Unsuitable or unlicensed photographs stay unmapped. The app then shows the category mark.
