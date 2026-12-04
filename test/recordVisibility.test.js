const assert = require("node:assert/strict");
const test = require("node:test");
const db = require("../config/db");
const invoiceModel = require("../models/invoiceModel");
const quotationModel = require("../models/quotationModel");
const invoiceController = require("../controllers/invoiceController");
const quotationController = require("../controllers/quotationController");

function captureQueries(t) {
  const originalExecute = db.execute;
  const queries = [];

  db.execute = async (sql, params = []) => {
    queries.push({ sql, params });
    return [[]];
  };

  t.after(() => {
    db.execute = originalExecute;
  });

  return queries;
}

test("Admin invoice quotation choices only include Admin-owned quotations", async (t) => {
  const queries = captureQueries(t);

  await quotationModel.getAllQuotations({
    period: "all",
    created_by: 42,
    for_invoice: true,
  });

  assert.match(queries[0].sql, /q\.created_by = \?/);
  assert.deepEqual(queries[0].params, [42]);
});

test("invoice-eligible quotations preserve Admin ownership scope", async (t) => {
  const queries = captureQueries(t);

  await invoiceModel.getInvoiceEligibleQuotations(7, undefined, 42);

  assert.match(queries[0].sql, /q\.created_by = \?/);
  assert.deepEqual(queries[0].params, [7, 42]);
});

test("Admins cannot directly record verified invoice payments", async () => {
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await invoiceController.recordPayment(
    {
      params: { id: "11" },
      user: { role: "Admin", user_id: 42 },
      body: {},
    },
    res
  );

  assert.equal(res.statusCode, 403);
  assert.match(res.body.message, /submitted for Super Admin verification/i);
});

test("Admin quotation PDF lookup cannot access a Super Admin-owned quotation", async (t) => {
  const queries = captureQueries(t);
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await quotationController.getQuotationPdf(
    {
      params: { id: "11" },
      user: { role: "Admin", user_id: 42 },
    },
    res
  );

  assert.equal(res.statusCode, 404);
  assert.match(queries[0].sql, /q\.created_by = \?/);
  assert.deepEqual(queries[0].params, [11, 42]);
});
