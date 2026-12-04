const assert = require("node:assert/strict");
const test = require("node:test");
const zlib = require("node:zlib");
const { createQuotationPdf } = require("../utils/quotationPdf");

async function getPdfText(quotation) {
  const pdf = await createQuotationPdf({
    quotation_number: "QUO-TEST",
    quotation_date: "2026-12-02",
    currency: "LKR",
    items: [],
    subtotal: 1000,
    discount_amount: 0,
    tax_amount: 0,
    total_amount: 1000,
    ...quotation,
  });
  const source = pdf.toString("latin1");
  const streams = [];
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;

  while ((match = streamPattern.exec(source))) {
    try {
      streams.push(
        zlib
          .inflateSync(Buffer.from(match[1], "latin1"))
          .toString("latin1")
      );
    } catch {
      // Ignore non-text or unsupported PDF streams.
    }
  }

  const content = streams.join("");
  return [...content.matchAll(/\[([^\]]*)\]\s*TJ/g)]
    .map(([, array]) =>
      [...array.matchAll(/<([0-9a-f]+)>|([^\s<>]+)/gi)]
        .map(([, hex, text]) => {
          if (hex) return Buffer.from(hex, "hex").toString("utf8");
          return /^-?\d+(?:\.\d+)?$/.test(text) ? "" : text;
        })
        .join("")
    )
    .join(" ");
}

test("quotation PDF includes advance payment and remaining balance", async () => {
  const text = await getPdfText({
    advance_payment_amount: 250,
    remaining_amount: 750,
  });

  assert.match(text, /Advance Payment/);
  assert.match(text, /Balance Due/);
  assert.match(text, /LKR 250\.00/);
  assert.match(text, /LKR 750\.00/);
});

test("quotation PDF omits advance payment rows when no payment is recorded", async () => {
  const text = await getPdfText({
    advance_payment_amount: 0,
    remaining_amount: 1000,
  });

  assert.doesNotMatch(text, /Advance Payment/);
  assert.doesNotMatch(text, /Balance Due/);
});

test("quotation PDF prints populated customer information and omits blank fields", async () => {
  const text = await getPdfText({
    customer_name: "A Customer",
    customer_company: "Example Company",
    customer_address: "10 Main Street",
    customer_city: "Colombo",
    customer_country: "Sri Lanka",
    customer_tax_number: "TAX-123",
    customer_email: "customer@example.com",
    customer_phone: "0771234567",
    customer_notes: "Preferred contact by email",
  });

  for (const detail of [
    "A Customer",
    "Example Company",
    "10 Main Street",
    "Colombo",
    "Sri Lanka",
    "TAX-123",
    "customer@example.com",
    "0771234567",
    "Preferred contact by email",
  ]) {
    assert.ok(text.includes(detail), `Expected customer detail: ${detail}`);
  }
  assert.doesNotMatch(text, /undefined|null/);
});
