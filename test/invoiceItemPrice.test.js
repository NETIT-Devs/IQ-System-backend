const assert = require("node:assert/strict");
const test = require("node:test");
const { normalizeInvoiceItemPrice } = require("../utils/invoiceItemPrice");

test("invoice item price normalizes numeric strings for calculations", () => {
  assert.deepEqual(normalizeInvoiceItemPrice({ unit_price: "125.50" }), {
    unitPrice: 125.5,
    priceText: null,
  });
});

test("invoice item text prices are retained with a zero calculation amount", () => {
  assert.deepEqual(normalizeInvoiceItemPrice({ unit_price: "Free" }), {
    unitPrice: 0,
    priceText: "Free",
  });
  assert.deepEqual(
    normalizeInvoiceItemPrice({ price_text: "Complimentary" }),
    {
      unitPrice: 0,
      priceText: "Complimentary",
    }
  );
});

test("invoice item price rejects missing values and labels over the column limit", () => {
  assert.equal(normalizeInvoiceItemPrice({}), null);
  assert.equal(
    normalizeInvoiceItemPrice({ price_text: "x".repeat(256) }),
    null
  );
});
