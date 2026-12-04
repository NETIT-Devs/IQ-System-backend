const db = require("../config/db");
const { getPeriodCondition } = require("../utils/periodFilter");

// Combine explicit date bounds or a preset period with an optional owner scope.
function buildDateFilter(column, filters, params, ownerColumn, ownerId) {
  const conditions = [];

  if (filters.startDate) {
    conditions.push(`${column} >= ?`);
    params.push(filters.startDate);
  }

  if (filters.endDate) {
    conditions.push(`${column} < DATE_ADD(?, INTERVAL 1 DAY)`);
    params.push(filters.endDate);
  }

  if (!filters.startDate && !filters.endDate) {
    conditions.push(getPeriodCondition(column, filters.period));
  }

  if (ownerColumn && ownerId !== undefined && ownerId !== null) {
    conditions.push(`${ownerColumn} = ?`);
    params.push(ownerId);
  }

  return conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
}

async function getReportSummary(filters, ownerId) {
  const invoiceParams = [];
  const invoiceDateFilter = buildDateFilter(
    "invoice_date",
    filters,
    invoiceParams,
    "created_by",
    ownerId
  );
  const quotationParams = [];
  const quotationDateFilter = buildDateFilter(
    "quotation_date",
    filters,
    quotationParams,
    "created_by",
    ownerId
  );

  const [[invoiceSummary]] = await db.execute(
    `SELECT
       COUNT(*) AS totalInvoices,
       COALESCE(SUM(CASE
         WHEN status = 'Paid'
           OR balance_due <= 0
           OR (total_amount > 0 AND amount_paid >= total_amount)
         THEN 1 ELSE 0
       END), 0) AS paidInvoices,
       COALESCE(SUM(CASE
         WHEN balance_due > 0
           AND due_date < CURDATE()
           AND status <> 'Paid'
           AND (total_amount <= 0 OR amount_paid < total_amount)
         THEN 1 ELSE 0
       END), 0) AS overdueInvoices,
       COALESCE(SUM(CASE
         WHEN balance_due > 0
           AND amount_paid > 0
           AND status <> 'Paid'
           AND (total_amount <= 0 OR amount_paid < total_amount)
           AND (due_date IS NULL OR due_date >= CURDATE())
         THEN 1 ELSE 0
       END), 0) AS partialInvoices,
       COALESCE(SUM(CASE
         WHEN balance_due > 0
           AND amount_paid <= 0
           AND status <> 'Paid'
           AND (due_date IS NULL OR due_date >= CURDATE())
         THEN 1 ELSE 0
       END), 0) AS unpaidInvoices,
       COALESCE(SUM(CASE
         WHEN status <> 'Paid' AND balance_due > 0 THEN balance_due
         ELSE 0
       END), 0) AS outstandingAmount
     FROM invoices
     ${invoiceDateFilter}`,
    invoiceParams
  );

  const [[quotationSummary]] = await db.execute(
    `SELECT COUNT(*) AS totalQuotations
     FROM quotations
     ${quotationDateFilter}`,
    quotationParams
  );

  return {
    totalInvoices: Number(invoiceSummary.totalInvoices),
    totalQuotations: Number(quotationSummary.totalQuotations),
    paidInvoices: Number(invoiceSummary.paidInvoices),
    partialInvoices: Number(invoiceSummary.partialInvoices),
    unpaidInvoices: Number(invoiceSummary.unpaidInvoices),
    overdueInvoices: Number(invoiceSummary.overdueInvoices),
    outstandingAmount: Number(invoiceSummary.outstandingAmount),
  };
}

async function getInvoiceReport(filters, ownerId) {
  const params = [];
  const dateFilter = buildDateFilter(
    "i.invoice_date",
    filters,
    params,
    "i.created_by",
    ownerId
  );
  const [rows] = await db.execute(
    `SELECT
       i.invoice_id,
       i.invoice_number,
       i.customer_id,
       c.customer_name,
       i.invoice_date,
       i.due_date,
       i.total_amount,
       i.amount_paid,
       i.balance_due,
       i.status,
       CASE
         WHEN i.status = 'Paid'
           OR i.balance_due <= 0
           OR (i.total_amount > 0 AND i.amount_paid >= i.total_amount)
         THEN 'Paid'
         WHEN i.due_date IS NOT NULL AND i.due_date < CURDATE() THEN 'Overdue'
         WHEN i.amount_paid > 0 THEN 'Partial'
         ELSE 'Unpaid'
       END AS payment_status
     FROM invoices i
     LEFT JOIN customers c
       ON c.customer_id = i.customer_id
     ${dateFilter}
     ORDER BY i.invoice_date DESC, i.invoice_id DESC`,
    params
  );

  return rows;
}

async function getQuotationReport(filters, ownerId) {
  const params = [];
  const dateFilter = buildDateFilter(
    "quotation_date",
    filters,
    params,
    "created_by",
    ownerId
  );
  const [rows] = await db.execute(
    `SELECT
       q.quotation_id,
       q.quotation_number,
       q.customer_id,
       q.created_by,
       q.quotation_date,
       q.total_amount,
       q.status,
       q.customer_status,
       q.approval_status
     FROM quotations q
     ${dateFilter}
     ORDER BY q.quotation_date DESC, q.quotation_id DESC`,
    params
  );

  return rows;
}

async function getMonthlyIncome(filters, ownerId) {
  // Support existing payment schemas that use different date-column names.
  const dateCandidates = [
    "payment_date",
    "paid_at",
    "transaction_date",
    "created_at",
  ];
  const [columns] = await db.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'payments'
       AND COLUMN_NAME IN (?, ?, ?, ?)`,
    dateCandidates
  );
  const availableColumns = new Set(columns.map((column) => column.COLUMN_NAME));
  const dateColumn = dateCandidates.find((candidate) =>
    availableColumns.has(candidate)
  );

  if (!dateColumn) {
    throw new Error(
      "The payments table must have a payment_date, paid_at, transaction_date, or created_at column."
    );
  }

  const params = [];
  const dateFilter = buildDateFilter(
    `p.\`${dateColumn}\``,
    filters,
    params,
    "i.created_by",
    ownerId
  );

  const [rows] = await db.execute(
    `SELECT
       DATE_FORMAT(p.\`${dateColumn}\`, '%b %Y') AS month_label,
       COALESCE(SUM(amount), 0) AS total_income
     FROM payments p
     INNER JOIN invoices i
       ON i.invoice_id = p.invoice_id
     ${dateFilter}
       AND p.payment_status = 'Verified'
     GROUP BY DATE_FORMAT(p.\`${dateColumn}\`, '%Y-%m')
     ORDER BY DATE_FORMAT(p.\`${dateColumn}\`, '%Y-%m') ASC`,
    params
  );

  return rows;
}

module.exports = {
  getReportSummary,
  getInvoiceReport,
  getQuotationReport,
  getMonthlyIncome,
};
