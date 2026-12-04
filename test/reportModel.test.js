const assert = require("node:assert/strict");
const test = require("node:test");
const db = require("../config/db");
const reportController = require("../controllers/reportController");
const {
  getReportSummary,
  getInvoiceReport,
  getQuotationReport,
  getMonthlyIncome,
} = require("../models/reportModel");

// Stub database reads so report-scope tests never touch stored business data.
function mockReportQueries(t) {
  const originalExecute = db.execute;
  const queries = [];

  db.execute = async (sql, params = []) => {
    queries.push({ sql, params });

    if (sql.includes("INFORMATION_SCHEMA.COLUMNS")) {
      return [[{ COLUMN_NAME: "payment_date" }]];
    }

    if (sql.includes("AS totalInvoices")) {
      return [[{
        totalInvoices: 0,
        paidInvoices: 0,
        partialInvoices: 0,
        overdueInvoices: 0,
        unpaidInvoices: 0,
        outstandingAmount: 0,
      }]];
    }

    if (sql.includes("AS totalQuotations")) {
      return [[{ totalQuotations: 0 }]];
    }

    return [[]];
  };

  t.after(() => {
    db.execute = originalExecute;
  });

  return queries;
}

test("admin report queries are scoped to that admin's records", async (t) => {
  const queries = mockReportQueries(t);
  const filters = { period: "1m" };
  const ownerId = 42;

  await getReportSummary(filters, ownerId);
  await getInvoiceReport(filters, ownerId);
  await getQuotationReport(filters, ownerId);
  await getMonthlyIncome(filters, ownerId);

  const scopedQueries = queries.filter(({ sql }) =>
    /created_by = \?|received_by = \?/.test(sql)
  );

  assert.equal(scopedQueries.length, 5);
  assert.deepEqual(
    scopedQueries.map(({ params }) => params[params.length - 1]),
    [ownerId, ownerId, ownerId, ownerId, ownerId]
  );
  assert.match(scopedQueries[4].sql, /i\.created_by = \?/);
  assert.match(scopedQueries[4].sql, /INNER JOIN invoices i/);
  assert.match(scopedQueries[4].sql, /p\.payment_status = 'Verified'/);
});

test("Super Admin report queries remain unscoped", async (t) => {
  const queries = mockReportQueries(t);

  await getReportSummary({ period: "1m" });

  assert.equal(
    queries.some(({ sql }) => /created_by = \?|received_by = \?/.test(sql)),
    false
  );
});

test("reports default to all-time data when no period is requested", async (t) => {
  const queries = mockReportQueries(t);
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

  await reportController.getSummary(
    { query: {}, user: { role: "Admin", user_id: 42 } },
    res
  );

  assert.equal(res.statusCode, 200);
  assert.match(queries[0].sql, /WHERE 1=1 AND created_by = \?/);
  assert.doesNotMatch(queries[0].sql, /DATE_SUB/);
});

test("invoice reports distinguish partial invoices from unpaid invoices", async (t) => {
  const queries = mockReportQueries(t);

  await getReportSummary({ period: "all" }, 42);
  await getInvoiceReport({ period: "all" }, 42);
  await getQuotationReport({ period: "all" }, 42);

  assert.match(queries[0].sql, /AS partialInvoices/);
  assert.match(queries[0].sql, /amount_paid > 0/);
  assert.match(queries[0].sql, /amount_paid <= 0/);
  assert.match(queries[0].sql, /status = 'Paid'/);
  assert.match(queries[0].sql, /amount_paid >= total_amount/);
  assert.match(queries[2].sql, /i\.status = 'Paid'/);
  assert.match(queries[2].sql, /i\.amount_paid >= i\.total_amount/);
  assert.match(queries[2].sql, /WHEN i\.amount_paid > 0 THEN 'Partial'/);
  assert.match(queries[2].sql, /i\.amount_paid/);
  assert.match(queries[2].sql, /i\.balance_due/);
  assert.match(queries[2].sql, /c\.customer_name/);
  assert.match(queries[3].sql, /q\.customer_status/);
  assert.match(queries[3].sql, /q\.approval_status/);
});
