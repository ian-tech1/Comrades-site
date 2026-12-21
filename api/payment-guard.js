import { normalizeKenyanPhone } from "./mpesa-transaction.js";

export const MAX_WHOLE_KES = 1000000;

export function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || ""),
  );
}

// Daraja STK amounts and portal prices are whole Kenyan shillings.
// Returns the integer amount, or null when the value must not be charged
// or stored as a price (fractional, negative, non-numeric, or too large).
export function wholeKesAmount(value, { allowZero = false } = {}) {
  if (value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  if (!Number.isInteger(amount)) return null;
  if (amount < (allowZero ? 0 : 1) || amount > MAX_WHOLE_KES) return null;
  return amount;
}

// Only Kenyan mobile numbers can receive an STK prompt. The support /
// administrator phone is never a valid fallback payer.
export function normalizeStkPhone(value) {
  const phone = normalizeKenyanPhone(value);
  return phone && /^254[17]\d{8}$/.test(phone) ? phone : null;
}

// Strip PostgREST filter syntax and LIKE wildcards from catalog search so a
// query can only ever be a literal substring search.
export function sanitizeCatalogQuery(value) {
  return String(value || "")
    .replace(/[,()*%_\\"]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function isValidEmail(value) {
  const email = String(value || "").trim();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

const MIME_BY_EXTENSION = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv",
  ".txt": "text/plain",
  ".rtf": "application/rtf",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
};

export function mimeForExtension(extension) {
  return MIME_BY_EXTENSION[String(extension || "").toLowerCase()] || "";
}

// Verify the leading bytes match the claimed document family, so an HTML or
// script payload renamed to .pdf/.docx is rejected at upload time.
// Plain-text formats (txt/csv/rtf) are checked for a NUL-free text start.
export function documentHeaderMatches(extension, input) {
  const bytes = Buffer.from(input || []);
  const ext = String(extension || "").toLowerCase();
  if (!bytes.length) return false;
  if (ext === ".pdf") return bytes.subarray(0, 5).toString("ascii") === "%PDF-";
  if ([".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp"].includes(ext))
    return bytes[0] === 0x50 && bytes[1] === 0x4b; // ZIP container (PK)
  if ([".doc", ".xls", ".ppt"].includes(ext))
    return (
      bytes.length >= 4 &&
      bytes[0] === 0xd0 &&
      bytes[1] === 0xcf &&
      bytes[2] === 0x11 &&
      bytes[3] === 0xe0
    ); // OLE compound file
  if (ext === ".rtf")
    return bytes.subarray(0, 5).toString("ascii") === "{\\rtf";
  if (ext === ".txt" || ext === ".csv")
    return !bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0);
  return false;
}
