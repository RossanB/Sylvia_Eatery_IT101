import { describe, expect, it } from "vitest";
import { csvCell, headerIndex, parseCsv, stripBom } from "@/domain/csv";

describe("portable CSV helper", () => {
  it("strips a UTF-8 BOM and keeps a leading-zero identifier as text", () => {
    const text = "\uFEFFcode,name\n001,Synthetic item\n";
    expect(stripBom(text).startsWith("code")).toBe(true);
    const parsed = parseCsv(text);
    expect(parsed.headers).toEqual(["code", "name"]);
    expect(csvCell(parsed.rows[0] ?? [], headerIndex(parsed.headers, "code"))).toBe("001");
    expect(csvCell(parsed.rows[0] ?? [], headerIndex(parsed.headers, "name"))).toBe("Synthetic item");
  });

  it("does not treat a leading-zero identifier as a number", () => {
    const parsed = parseCsv("barcode,name\n001,Synthetic milk\n");
    const barcode = csvCell(parsed.rows[0] ?? [], 0);
    expect(barcode).toBe("001");
    expect(barcode).not.toBe("1");
  });
});
