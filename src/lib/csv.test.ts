import { describe, expect, it } from "vitest";
import { escapeCsvField, slugify, toCsv } from "./csv";

describe("csv", () => {
  it("escapes commas, quotes, and newlines", () => {
    expect(escapeCsvField('a"b')).toBe('"a""b"');
    expect(escapeCsvField("a,b")).toBe('"a,b"');
    expect(escapeCsvField("a\nb")).toBe('"a\nb"');
    expect(escapeCsvField("plain")).toBe("plain");
    expect(escapeCsvField(null)).toBe("");
  });

  it("guards spreadsheet formulas", () => {
    for (const f of ["=1+1", "+cmd", "-2", "@user", "\tindented"]) {
      expect(escapeCsvField(f).startsWith("'")).toBe(true);
    }
  });

  it("emits UTF-8 BOM and CRLF rows", () => {
    const csv = toCsv(["a", "b"], [["x", "y, z"]]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("a,b\r\n");
    expect(csv).toContain('"y, z"');
  });

  it("slugifies playlist names deterministically", () => {
    expect(slugify("Chill & Focus!", 0)).toBe("01-chill-focus");
    expect(slugify("", 9)).toBe("10-playlist");
  });
});
