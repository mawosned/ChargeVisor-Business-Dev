import { readFile } from "node:fs/promises";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { fail } from "./common.mjs";

const columns = {
  transactionId: "Transaktion",
  startedAt: "Beginn (UTC)",
  endedAt: "Ende (UTC)",
  chargerName: "Wallbox",
  serialNumber: "Seriennummer",
  cardLabel: "RFID",
  person: "Nutzer",
  startType: "Startart",
  status: "Status",
  meterStartWh: "Zähler Start (Wh)",
  meterStopWh: "Zähler Ende (Wh)",
  energyWh: "Energie (Wh)",
  durationSeconds: "Dauer (s)",
  averagePowerW: "Durchschnitt (W)",
  peakPowerW: "Spitze (W)",
  pricePerKwh: "Preis/kWh",
  cost: "Kosten",
  currency: "Währung",
  stopReason: "Endgrund",
};
const mime = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};
const amount = (k) => ["cost", "pricePerKwh"].includes(k);
async function render({ format, rows, period }) {
  if (format === "csv") {
    const escape = (v) => '"' + String(v ?? "").replaceAll('"', '""') + '"';
    const lines = [
      Object.values(columns),
      ...rows.map((row) =>
        Object.keys(columns).map((k) => {
          const v = row[k];
          if (v instanceof Date) return v.toISOString();
          if (typeof v === "number" || (amount(k) && v != null))
            return String(v).replace(".", ",");
          return typeof v === "string" && /^[\s\u0000-\u001f]*[=+@-]/.test(v)
            ? "'" + v
            : v;
        }),
      ),
    ];
    return Buffer.from(
      "\uFEFF" + lines.map((line) => line.map(escape).join(";")).join("\r\n"),
    );
  }
  if (format === "xlsx") {
    const { default: writeExcelFile } = await import("write-excel-file/node");
    const data = [
      Object.values(columns),
      ...rows.map((row) =>
        Object.keys(columns).map((key) => {
          const value = row[key];
          if (value instanceof Date)
            return { type: Date, value, format: "yyyy-mm-dd hh:mm:ss" };
          if (amount(key) && value != null)
            return {
              type: Number,
              value: Number(value),
              format: key === "cost" ? "0.00" : "0.0000",
            };
          return value ?? null;
        }),
      ),
    ];
    const { getCellAddress, insertElementMarkupAccordingToOrderOfSiblings } =
      await import("write-excel-file/utility");
    const sheet = "xl/worksheets/sheet{id}.xml";
    const end = getCellAddress(
      data.length - 1,
      Object.keys(columns).length - 1,
    );
    const filter = {
      files: {
        transform: {
          [sheet]: {
            transform: (xml) =>
              insertElementMarkupAccordingToOrderOfSiblings(
                xml,
                sheet,
                "worksheet",
                '<autoFilter ref="A1:' + end + '"/>',
              ),
          },
        },
      },
    };
    return writeExcelFile(
      data,
      {
        sheet: "BLiTZ",
        columns: Object.keys(columns).map(() => ({ width: 22 })),
        stickyRowsCount: 1,
      },
      { features: [filter] },
    ).toBuffer();
  }
  const { default: PDF } = await import("pdfkit"),
    doc = new PDF({ margin: 48, size: "A4" });
  const chunks = [];
  const finished = new Promise((yes, no) =>
    doc
      .on("data", (c) => chunks.push(c))
      .on("end", () => yes(Buffer.concat(chunks)))
      .on("error", no),
  );
  const logo = await readFile(
    new URL("./blitz-logo.svg", import.meta.url),
    "utf8",
  );
  const paths = Array.from(
    logo.matchAll(/<path[^>]+ d="([^"]+)"/g),
    (m) => m[1],
  );
  function page() {
    doc.save().translate(48, 35).scale(0.055);
    for (const path of paths) doc.path(path).fill("#171f24", "even-odd");
    doc.restore();
    doc.fillColor("#171f24").fontSize(21).text("Ladebericht", 185, 40);
    doc
      .fontSize(9)
      .text("WALECTRA | Mayer & Obeser GbR | info@walectra.de", 48, 775, {
        lineBreak: false,
      });
    doc.text(period, 48, 76);
  }
  page();
  doc.fontSize(10).text(rows.length + " Ladevorgänge", 48, 96);
  const energy = rows.filter((r) => r.energyWh != null);
  if (energy.length)
    doc.text(energy.reduce((sum, r) => sum + r.energyWh, 0) + " Wh erfasst");
  const costs = new Map();
  for (const r of rows)
    if (r.cost != null)
      costs.set(
        r.currency,
        (costs.get(r.currency) || 0) + Math.round(Number(r.cost) * 100),
      );
  for (const [currency, cents] of costs)
    doc.text((cents / 100).toFixed(2) + " " + currency);
  for (const r of rows) {
    if (doc.y > 690) {
      doc.addPage();
      page();
      doc.y = 100;
    }
    doc
      .moveDown()
      .fontSize(10)
      .text(
        r.startedAt.toISOString() +
          "   " +
          r.chargerName +
          "   #" +
          r.transactionId,
        { width: 500 },
      );
    doc
      .fontSize(9)
      .text(
        [
          r.cardLabel,
          r.person,
          r.energyWh == null ? null : r.energyWh + " Wh",
          r.cost == null ? "Preis unbekannt" : r.cost + " " + r.currency,
        ]
          .filter(Boolean)
          .join("   |   "),
        { width: 495 },
      );
  }
  doc.end();
  return finished;
}
if (!isMainThread && workerData?.blitzReport) {
  const bytes = await render(workerData);
  parentPort.postMessage(bytes);
}
let active = 0;
export async function buildExport(format, rows, period) {
  if (!Object.hasOwn(mime, format)) fail(400, "INVALID_FORMAT");
  if (active >= 1) fail(429, "EXPORT_BUSY");
  active++;
  try {
    const bytes = await new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { blitzReport: true, format, rows, period },
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      w.once("message", resolve);
      w.once("error", reject);
      w.once("exit", (code) => {
        if (code) reject(new Error("EXPORT_FAILED"));
      });
    });
    return { bytes: Buffer.from(bytes), mime: mime[format], format };
  } finally {
    active--;
  }
}
