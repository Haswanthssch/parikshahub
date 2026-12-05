import { describe, expect, it } from "vitest";
import { CorruptSheetError, decodeSheet, encodeSheet } from "../src/sheet.js";

describe("sheet image format", () => {
  const s = { sheetId: "hub-1-b-1-0", candidateId: "c1", shift: 2, marks: ["A", "", "BC", "?"] };
  it("round-trips the OMR marks through a valid PNG", () => {
    const png = encodeSheet(s);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(decodeSheet(png)).toEqual(s);
  });
  it("a flipped byte or random bytes are a CorruptSheetError, never a wrong reading", () => {
    const png = encodeSheet(s);
    png[40] = png[40]! ^ 0xff;
    expect(() => decodeSheet(png)).toThrow(CorruptSheetError);
    expect(() => decodeSheet(Buffer.from("garbage"))).toThrow(CorruptSheetError);
  });
});
