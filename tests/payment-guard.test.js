import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  documentHeaderMatches,
  isUuid,
  isValidEmail,
  mimeForExtension,
  normalizeStkPhone,
  sanitizeCatalogQuery,
  wholeKesAmount,
} from "../api/payment-guard.js";
import { isValidMpesaConfirmation } from "../api/payment-proof.js";

const apiSource = () =>
  readFile(new URL("../api/index.js", import.meta.url), "utf8");
const appSource = () =>
  readFile(new URL("../public/app.js", import.meta.url), "utf8");

test("STK amounts must be whole shillings, never rounded or floored to 1", () => {
  assert.equal(wholeKesAmount(50), 50);
  assert.equal(wholeKesAmount("50"), 50);
  assert.equal(wholeKesAmount(0), null);
  assert.equal(wholeKesAmount(0, { allowZero: true }), 0);
  assert.equal(wholeKesAmount(50.5), null);
  assert.equal(wholeKesAmount(0.4), null);
  assert.equal(wholeKesAmount(-10), null);
  assert.equal(wholeKesAmount("abc"), null);
  assert.equal(wholeKesAmount(""), null);
  assert.equal(wholeKesAmount(1000001), null);
});

test("STK phone must be the payer's Kenyan mobile, in any local format", () => {
  assert.equal(normalizeStkPhone("0712345678"), "254712345678");
  assert.equal(normalizeStkPhone("0112345678"), "254112345678");
  assert.equal(normalizeStkPhone("+254 712 345 678"), "254712345678");
  assert.equal(normalizeStkPhone("254712345678"), "254712345678");
  assert.equal(normalizeStkPhone("0201234567"), null); // landline cannot take STK
  assert.equal(normalizeStkPhone("0712"), null);
  assert.equal(normalizeStkPhone(""), null);
  assert.equal(normalizeStkPhone(null), null);
});

test("mocked Daraja callback proof: exact match only, replay-safe inputs", () => {
  const expected = {
    resultCode: 0,
    amount: 50,
    expectedAmount: 50,
    payerPhone: "254712345678",
    expectedPhone: "0712345678",
    receipt: "UJ123ABC45",
  };
  assert.equal(isValidMpesaConfirmation(expected), true);
  // Amount or phone tampering, failure code, or missing receipt never unlock.
  assert.equal(isValidMpesaConfirmation({ ...expected, amount: 1 }), false);
  assert.equal(
    isValidMpesaConfirmation({ ...expected, payerPhone: "254700000000" }),
    false,
  );
  assert.equal(
    isValidMpesaConfirmation({ ...expected, resultCode: 1032 }),
    false,
  );
  assert.equal(isValidMpesaConfirmation({ ...expected, receipt: "" }), false);
  assert.equal(
    isValidMpesaConfirmation({ ...expected, receipt: "not a receipt!" }),
    false,
  );
});

test("catalog search cannot inject PostgREST filter syntax or wildcards", () => {
  assert.equal(
    sanitizeCatalogQuery("maths,available.eq.false"),
    "maths available.eq.false",
  );
  assert.equal(sanitizeCatalogQuery("%_()"), "");
  assert.equal(sanitizeCatalogQuery('a"b\\c'), "a b c");
  assert.equal(sanitizeCatalogQuery("  KCSE   Maths  "), "KCSE Maths");
  assert.equal(sanitizeCatalogQuery("x".repeat(200)).length, 80);
});

test("uploaded document bytes must match the claimed format", () => {
  assert.equal(
    documentHeaderMatches(".pdf", Buffer.from("%PDF-1.7 rest")),
    true,
  );
  assert.equal(
    documentHeaderMatches(".pdf", Buffer.from("<html><script>1</script>")),
    false,
  );
  assert.equal(
    documentHeaderMatches(".docx", Buffer.from([0x50, 0x4b, 3, 4])),
    true,
  );
  assert.equal(documentHeaderMatches(".docx", Buffer.from("%PDF-1.7")), false);
  assert.equal(
    documentHeaderMatches(".doc", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0])),
    true,
  );
  assert.equal(documentHeaderMatches(".rtf", Buffer.from("{\\rtf1 hi}")), true);
  assert.equal(documentHeaderMatches(".txt", Buffer.from("plain notes")), true);
  assert.equal(
    documentHeaderMatches(".txt", Buffer.from([0x41, 0x00, 0x42])),
    false,
  );
  assert.equal(documentHeaderMatches(".exe", Buffer.from("MZ")), false);
  assert.equal(documentHeaderMatches(".pdf", Buffer.alloc(0)), false);
  assert.equal(mimeForExtension(".pdf"), "application/pdf");
  assert.equal(mimeForExtension(".html"), "");
});

test("ids and emails are validated before database lookups", () => {
  assert.equal(isUuid("123e4567-e89b-42d3-a456-426614174000"), true);
  assert.equal(isUuid("../../etc/passwd"), false);
  assert.equal(isUuid("1"), false);
  assert.equal(isValidEmail("learner@example.co.ke"), true);
  assert.equal(isValidEmail("not-an-email"), false);
  assert.equal(isValidEmail("a@b"), false);
});

test("STK route never falls back to the support phone and blocks double payment", async () => {
  const source = await apiSource();
  assert.doesNotMatch(
    source,
    /b\.phone \|\|\s*u\.phone \|\|\s*s\.support_phone/,
  );
  assert.match(source, /normalizeStkPhone\(b\.phone \|\| u\.phone\)/);
  assert.match(source, /You already own this paper/);
  assert.match(source, /chargeAmount = wholeKesAmount\(amount\)/);
  assert.doesNotMatch(source, /Math\.max\(1, Math\.round\(amount\)\)/);
});

test("callback replay, merchant mismatch and archived payments cannot unlock", async () => {
  const source = await apiSource();
  assert.match(source, /merchantMismatch/);
  assert.match(source, /archivedPayment/);
  assert.match(source, /payment\.callback\.replay_mismatch/);
  assert.match(source, /ignoreDuplicates: true/);
  assert.match(source, /DARAJA_CALLBACK_TOKEN/);
});

test("paid requests are terminal and downloads stay owner-checked", async () => {
  const source = await apiSource();
  assert.match(source, /\.neq\("status", "paid"\)/);
  assert.match(source, /skippedPaidOrMissing/);
  assert.match(source, /Complete payment for this paper before downloading/);
  assert.match(source, /createSignedUrl\(paper\.storage_path, 120/);
  assert.match(source, /cache-control", "private, no-store"/);
});

test("signed uploads verify stored size, checksum and document header", async () => {
  const source = await apiSource();
  assert.match(source, /storedChecksum !== checksum/);
  assert.match(source, /documentHeaderMatches\(ext, storedBytes\)/);
  assert.match(source, /documentHeaderMatches\(ext, buffer\)/);
});

test("catalog filters and free papers are wired in the UI", async () => {
  const app = await appSource();
  for (const id of ["fSubject", "fType", "fLevel", "fYear", "fSort"])
    assert.match(app, new RegExp(id));
  assert.match(app, /Get free download/);
  assert.match(app, /notificationsBtn/);
  assert.doesNotMatch(app, /default STK checkout phone/);
});
