const assert = require("node:assert/strict");
const test = require("node:test");
const zlib = require("node:zlib");
const { createInvoicePdf } = require("../utils/invoicePdf");

async function getPdfContent(invoice) {
  const pdf = await createInvoicePdf({
    invoice_number: "INV-TEST",
    invoice_date: "2026-12-03",
    currency: "LKR",
    items: [],
    subtotal: 1000,
    discount_amount: 0,
    tax_amount: 0,
    total_amount: 1000,
    amount_paid: 0,
    balance_due: 1000,
    status: "Issued",
    payment_history: [],
    ...invoice,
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

  return streams.join("");
}

async function getPdfText(invoice) {
  const content = await getPdfContent(invoice);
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

test("invoice PDF shows Advanced for a verified advance payment", async () => {
  const text = await getPdfText({
    amount_paid: 200,
    balance_due: 800,
    payment_history: [
      { payment_status: "Verified", payment_type: "Advance" },
    ],
  });

  assert.match(text, /ADVANCED/);
  assert.doesNotMatch(text, /ISSUED/);
});

test("invoice PDF shows Partial instead of Paid for a partial payment", async () => {
  const text = await getPdfText({
    amount_paid: 500,
    balance_due: 500,
    payment_history: [
      { payment_status: "Verified", payment_type: "Partial" },
    ],
  });

  assert.match(text, /PARTIAL/);
  assert.doesNotMatch(text, /FULLY PAID/);
});

test("invoice PDF shows Paid when verified payments cover the invoice total", async () => {
  const text = await getPdfText({
    status: "Paid",
    amount_paid: 1000,
    balance_due: 0,
    payment_history: [
      { payment_status: "Verified", payment_type: "Full Payment" },
    ],
  });

  assert.match(text, /\bPAID\b/);
  assert.doesNotMatch(text, /FULLY PAID|ISSUED/);
});

test("invoice PDF uses verified history when saved invoice totals are stale", async () => {
  const text = await getPdfText({
    amount_paid: 0,
    balance_due: 1000,
    payment_history: [
      { payment_status: "Verified", payment_type: "ADVANCED", amount: 200 },
    ],
  });

  assert.match(text, /ADVANCED/);
  assert.doesNotMatch(text, /ISSUED|UNPAID/);
});

test("invoice PDF shows Unpaid when there are no verified payments", async () => {
  const text = await getPdfText({
    payment_history: [
      { payment_status: "Pending", payment_type: "Advance" },
    ],
  });

  assert.match(text, /UNPAID/);
  assert.doesNotMatch(text, /ADVANCED/);
  assert.doesNotMatch(text, /ISSUED/);
});

test("invoice PDF uses a recognized payment status before deriving one", async () => {
  const text = await getPdfText({
    status: "Advanced",
    amount_paid: 500,
    payment_history: [
      { payment_status: "Verified", payment_type: "Partial" },
    ],
  });

  assert.match(text, /ADVANCED/);
  assert.doesNotMatch(text, /PARTIAL/);
});

test("invoice PDF uses payment_status when invoice status is a workflow status", async () => {
  const text = await getPdfText({
    status: "Issued",
    payment_status: "Partial",
    amount_paid: 0,
  });

  assert.match(text, /PARTIAL/);
  assert.doesNotMatch(text, /ISSUED|UNPAID/);
});

test("invoice PDF uses the matching filled status badge palette", async () => {
  const palettes = [
    ["Advanced", "#F5F3FF", "#7C3AED"],
    ["Paid", "#DCFCE7", "#15803D"],
    ["Partial", "#FEF3C7", "#B45309"],
    ["Unpaid", "#FEE2E2", "#B91C1C"],
  ];
  const toPdfRgb = (hex) =>
    [1, 3, 5]
      .map((index) => (parseInt(hex.slice(index, index + 2), 16) / 255).toString())
      .join(" ");

  for (const [status, background, textColor] of palettes) {
    const content = await getPdfContent({ status });

    assert.ok(content.includes(`${toPdfRgb(background)} scn`), `${status} background`);
    assert.ok(content.includes(`${toPdfRgb(textColor)} scn`), `${status} text color`);
  }
});

test("invoice PDF omits invoice and company Terms and Conditions", async () => {
  const pdf = await createInvoicePdf(
    {
      invoice_number: "INV-TEST",
      invoice_date: "2026-12-03",
      terms_and_conditions: "Invoice-specific terms",
      items: [],
    },
    { default_terms_and_conditions: "Company default terms" }
  );
  const source = pdf.toString("latin1");
  const streams = [...source.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map(([, stream]) => {
      try {
        return zlib.inflateSync(Buffer.from(stream, "latin1")).toString("latin1");
      } catch {
        return "";
      }
    })
    .join("");

  assert.doesNotMatch(streams, /Terms and Conditions/);
  assert.doesNotMatch(streams, /Invoice-specific terms|Company default terms/);
});

test("invoice PDF displays a saved text price label", async () => {
  const text = await getPdfText({
    items: [{ item_name: "Consultation", unit_price: 0, price_text: "Free" }],
  });

  assert.match(text, /Free/);
});
