import { crc32 } from "node:zlib";

/**
 * The answer sheet "image" format shared by the hub simulator (writer) and scoring (reader): a
 * real, viewable 1x1 PNG whose tEXt chunk "omr" carries what an OMR scanner would have read.
 * Marks per question: "A".."D", "" blank, two letters ("AC") = several marked, "?" = smudged,
 * which a machine cannot read (the sheet goes to a person, scenario 8).
 */
export type SheetMarks = { sheetId: string; candidateId: string; shift: number; marks: string[] };

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
};
// 1x1 white pixel, 8-bit greyscale, zlib-compressed scanline [filter 0, 0xff].
const IHDR = Buffer.from("0000000100000001080000000000", "hex").subarray(0, 13);
const IDAT = Buffer.from("789c63f80f0001010100", "hex");

export function encodeSheet(s: SheetMarks): Buffer {
  return Buffer.concat([SIG, chunk("IHDR", IHDR), chunk("tEXt", Buffer.from(`omr\0${JSON.stringify(s)}`, "latin1")), chunk("IDAT", IDAT), chunk("IEND", Buffer.alloc(0))]);
}

export class CorruptSheetError extends Error { override name = "CorruptSheetError"; }

/** Parse a sheet image; throws CorruptSheetError for anything that is not a valid sheet. */
export function decodeSheet(b: Buffer): SheetMarks {
  if (b.length < 8 || !b.subarray(0, 8).equals(SIG)) throw new CorruptSheetError("not a PNG");
  for (let i = 8; i + 12 <= b.length;) {
    const len = b.readUInt32BE(i);
    if (i + 12 + len > b.length) throw new CorruptSheetError("truncated chunk");
    const type = b.toString("latin1", i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    if ((crc32(b.subarray(i + 4, i + 8 + len)) >>> 0) !== b.readUInt32BE(i + 8 + len)) throw new CorruptSheetError(`bad CRC in ${type}`);
    if (type === "tEXt" && data.toString("latin1").startsWith("omr\0")) {
      try {
        const s = JSON.parse(data.toString("latin1").slice(4)) as SheetMarks;
        if (typeof s.sheetId !== "string" || typeof s.candidateId !== "string" || !Array.isArray(s.marks)) throw new Error("shape");
        return s;
      } catch { throw new CorruptSheetError("unreadable OMR data"); }
    }
    i += 12 + len;
  }
  throw new CorruptSheetError("no OMR data");
}
