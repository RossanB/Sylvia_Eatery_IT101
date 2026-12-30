"""Local demonstration photograph processing. Does not change application dependencies."""

from __future__ import annotations

import json
from pathlib import Path

from PIL import Image, ImageFilter, ImageStat

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / ".tmp-item61-photos"
RAW = WORK / "raw"
PROCESSED = WORK / "processed"
CANVAS = 512
PAD = 36


def edge_stats(image: Image.Image) -> tuple[tuple[int, int, int], float]:
    rgb = image.convert("RGB")
    width, height = rgb.size
    samples = []
    for x in range(width):
        samples.append(rgb.getpixel((x, 0)))
        samples.append(rgb.getpixel((x, height - 1)))
    for y in range(height):
        samples.append(rgb.getpixel((0, y)))
        samples.append(rgb.getpixel((width - 1, y)))
    avg = tuple(int(sum(pixel[i] for pixel in samples) / len(samples)) for i in range(3))
    variance = sum(sum((pixel[i] - avg[i]) ** 2 for i in range(3)) for pixel in samples) / len(samples)
    return avg, variance ** 0.5


def remove_plain_background(image: Image.Image) -> tuple[Image.Image, str]:
    source = image.convert("RGBA")
    if source.getextrema()[3][0] < 250:
        return source, "kept existing transparency"
    avg, spread = edge_stats(source)
    if spread > 28:
        return source, "background too varied for automatic removal"
    rgb = source.convert("RGB")
    width, height = rgb.size
    mask = Image.new("L", (width, height), 0)
    pixels = rgb.load()
    marked = mask.load()
    stack = [(x, 0) for x in range(width)] + [(x, height - 1) for x in range(width)]
    stack += [(0, y) for y in range(height)] + [(width - 1, y) for y in range(height)]
    seen = set()
    while stack:
        x, y = stack.pop()
        if (x, y) in seen or x < 0 or y < 0 or x >= width or y >= height:
            continue
        seen.add((x, y))
        pixel = pixels[x, y]
        distance = sum((pixel[i] - avg[i]) ** 2 for i in range(3)) ** 0.5
        if distance > 42:
            continue
        marked[x, y] = 255
        stack.extend(((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)))
    mask = mask.filter(ImageFilter.MaxFilter(3))
    alpha = Image.eval(mask, lambda value: 0 if value > 0 else 255)
    coverage = ImageStat.Stat(alpha).mean[0] / 255
    if coverage < 0.12 or coverage > 0.92:
        return source, "background removal rejected; product coverage looked damaged"
    result = source.copy()
    result.putalpha(alpha)
    return result, "removed plain edge background"


def fit_canvas(image: Image.Image) -> Image.Image:
    rgba = image.convert("RGBA")
    bbox = rgba.getbbox()
    if bbox:
        rgba = rgba.crop(bbox)
    max_side = CANVAS - PAD * 2
    scale = min(max_side / rgba.width, max_side / rgba.height, 1.0)
    if scale < 1:
        size = (max(1, int(rgba.width * scale)), max(1, int(rgba.height * scale)))
        rgba = rgba.resize(size, Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    left = (CANVAS - rgba.width) // 2
    top = (CANVAS - rgba.height) // 2
    canvas.paste(rgba, (left, top), rgba)
    return canvas


def process_file(source: Path, dest: Path) -> dict:
    image = Image.open(source)
    cutout, note = remove_plain_background(image)
    canvas = fit_canvas(cutout)
    dest.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dest, "PNG", optimize=True)
    return {
        "source": source.name,
        "output": dest.name,
        "processing": note,
        "width": canvas.width,
        "height": canvas.height,
    }


def main() -> None:
    PROCESSED.mkdir(parents=True, exist_ok=True)
    results = []
    for source in sorted(RAW.glob("*")):
        if source.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
            continue
        dest = PROCESSED / f"{source.stem}.png"
        results.append(process_file(source, dest))
        print(f"{source.name}: {results[-1]['processing']}")
    (WORK / "processed.json").write_text(json.dumps(results, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
