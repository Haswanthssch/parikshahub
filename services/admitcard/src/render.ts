import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";

export type CardData = {
  applicantId: string; fullName: string; dob: string; photoVersion: number; photoKey: string | null;
  centreCode: string; shift: number; seatType: string;
};

/** The inputs that define a card. Same inputs = same card (same id, same object, same QR). */
export const cardInputs = (runId: string, c: CardData) =>
  `${c.applicantId}|${runId}|${c.centreCode}|${c.shift}|${c.seatType}|${c.photoVersion}`;

export function cardId(runId: string, c: CardData): string {
  const h = createHash("sha256").update(cardInputs(runId, c)).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** QR token: card id + HMAC, so a forged card cannot point at a real record. */
export const signToken = (secret: string, id: string) => `${id}.${createHmac("sha256", secret).update(id).digest("base64url").slice(0, 22)}`;
export function verifyToken(secret: string, token: string): string | undefined {
  const [id, mac] = token.split(".");
  if (!id || !mac) return undefined;
  const want = Buffer.from(signToken(secret, id).split(".")[1]!);
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got) ? id : undefined;
}

const SHIFT_TIMES: Record<number, string> = { 1: "Day 1, 09:30-12:00", 2: "Day 1, 14:30-17:00", 3: "Day 2, 09:30-12:00" };

/** One admit card PDF. Fixed metadata dates so the same inputs give the same bytes. */
export async function renderCard(c: CardData & { cardId: string; verifyUrl: string }, photo: Buffer | undefined): Promise<Buffer> {
  const qr = await QRCode.toBuffer(c.verifyUrl, { margin: 1, width: 160 });
  const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: "Admit Card", CreationDate: new Date(0), ModDate: new Date(0) } });
  const chunks: Buffer[] = [];
  doc.on("data", (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  doc.fontSize(18).text("Saptagiri State Recruitment Board", { align: "center" });
  doc.fontSize(14).text("Written Examination - Admit Card", { align: "center" }).moveDown();
  if (photo) doc.image(photo, 420, 120, { fit: [110, 140] });
  else doc.rect(420, 120, 110, 140).stroke().fontSize(9).text("Photo pending", 440, 185);
  doc.fontSize(11).text("", 48, 130);
  for (const [k, v] of [
    ["Name", c.fullName], ["Date of birth", c.dob], ["Application ID", c.applicantId],
    ["Centre", c.centreCode], ["Shift", `${c.shift} (${SHIFT_TIMES[c.shift] ?? ""})`],
    ["Seat", c.seatType === "ground" ? "Ground floor" : "General"], ["Card ID", c.cardId],
  ]) doc.text(`${k}: ${v}`, { lineGap: 6 });
  doc.image(qr, 48, 330, { width: 140 });
  doc.fontSize(9).text("Scan to check this card is valid. A replaced card shows INVALID.", 200, 390, { width: 300 });
  doc.end();
  return done;
}
