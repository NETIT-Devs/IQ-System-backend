const db = require("../config/db");

const {
  getAllQuotations,
  getQuotationById,
  getNextQuotationNumber,
  createQuotationWithItems,
  updateQuotationWithItems,
  setQuotationWorkCompletion,
  deleteQuotationById,
} = require("../models/quotationModel");

const { getActiveServices } = require("../models/serviceCatalogModel");
const { getCompanySettings } = require("../models/companySettingsModel");
const { createQuotationPdf } = require("../utils/quotationPdf");
const { createAuditLog } = require("../models/auditLogModel");
const { normalizePeriod } = require("../utils/periodFilter");
const {
  createNotification,
  createNotificationsForRole,
} = require("../models/notificationModel");

async function writeNotifications(notification, recipients) {
  try {
    await recipients(notification);
  } catch (error) {
    console.error("Create quotation notification error:", error);
  }
}

async function notifyQuotationCreator(quotationId, buildNotification) {
  try {
    const quotation = await getQuotationById(quotationId);
    if (!quotation?.created_by) return;

    await createNotification({
      ...buildNotification(quotation),
      userId: quotation.created_by,
      referenceType: "quotation",
      referenceId: quotationId,
    });
  } catch (error) {
    console.error("Notify quotation creator error:", error);
  }
}

// --------------------------------------------------
// Helpers
// --------------------------------------------------

function getQuotationOwnerId(req) {
  return req.user?.role === "Super Admin" ? undefined : req.user?.user_id;
}

function isValidDate(value) {
  if (!value || typeof value !== "string") return false;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

async function getNextQuotationNumberPreview(req, res) {
  const quotationDate = req.query.date || new Date().toISOString().slice(0, 10);
  if (!isValidDate(quotationDate)) {
    return res.status(400).json({
      success: false,
      message: "A valid quotation date is required.",
    });
  }

  try {
    const quotationNumber = await getNextQuotationNumber(quotationDate);
    return res.json({
      success: true,
      quotation_number: quotationNumber,
    });
  } catch (error) {
    console.error("Get next quotation number error:", error);
    return res.status(
      error.code === "QUOTATION_NUMBER_LOCK_TIMEOUT" ? 503 : 500
    ).json({
      success: false,
      message:
        error.code === "QUOTATION_NUMBER_LOCK_TIMEOUT"
          ? error.message
          : "Failed to generate the next quotation number.",
    });
  }
}

function addProjectDuration(startDate, duration, unit) {
  if (
    !startDate ||
    duration === null ||
    duration === undefined ||
    duration === ""
  ) {
    return null;
  }

  const amount = Number(duration);

  if (!Number.isFinite(amount) || amount < 0) return null;

  const date = new Date(`${startDate}T00:00:00.000Z`);

  if (Number.isNaN(date.getTime())) return null;

  if (unit === "Days") {
    date.setUTCDate(date.getUTCDate() + amount);
  } else if (unit === "Weeks") {
    date.setUTCDate(date.getUTCDate() + amount * 7);
  } else if (unit === "Months") {
    date.setUTCMonth(date.getUTCMonth() + amount);
  } else {
    return null;
  }

  return date.toISOString().slice(0, 10);
}

// --------------------------------------------------
// Validate quotation and customer data
// --------------------------------------------------

function validateQuotationData(body) {
  const {
    quotation_number,
    customer_id,
    customer_name,
    company_name,
    email,
    phone,
    address,
    city,
    country,
    tax_number,
    customer_notes,
    quotation_date,
    project_start_date,
    estimated_duration,
    duration_unit,
    valid_until,
    currency,
    discount_amount,
    notes,
    terms_and_conditions,
    advance_payment_amount,
    advance_payment,
    copy_from_quotation_id,
    duplicate_from_quotation_id,
    items,
    status,
    approval_status,
  } = body || {};

  const errors = [];

  if (
    !quotation_number ||
    typeof quotation_number !== "string" ||
    !quotation_number.trim()
  ) {
    errors.push("Quotation number is required.");
  }

  if (
    (copy_from_quotation_id !== undefined &&
      copy_from_quotation_id !== null &&
      copy_from_quotation_id !== "" &&
      (!Number.isInteger(Number(copy_from_quotation_id)) ||
        Number(copy_from_quotation_id) <= 0)) ||
    (duplicate_from_quotation_id !== undefined &&
      duplicate_from_quotation_id !== null &&
      duplicate_from_quotation_id !== "" &&
      (!Number.isInteger(Number(duplicate_from_quotation_id)) ||
        Number(duplicate_from_quotation_id) <= 0))
  ) {
    errors.push("Invalid copy source quotation ID.");
  }

  let normalizedCustomerId = null;

  if (
    customer_id !== undefined &&
    customer_id !== null &&
    String(customer_id).trim() !== ""
  ) {
    normalizedCustomerId = Number(customer_id);

    if (
      !Number.isInteger(normalizedCustomerId) ||
      normalizedCustomerId <= 0
    ) {
      errors.push("Customer ID must be a valid positive integer.");
    }
  } else if (
    typeof customer_name !== "string" ||
    !customer_name.trim()
  ) {
    errors.push(
      "Customer name is required when creating a quotation without a customer ID."
    );
  }

  if (
    email !== undefined &&
    email !== null &&
    email !== "" &&
    (typeof email !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
  ) {
    errors.push("A valid customer email is required.");
  }

  if (
    phone !== undefined &&
    phone !== null &&
    phone !== "" &&
    typeof phone !== "string"
  ) {
    errors.push("Customer phone must be a string.");
  } else if (
    (typeof phone !== "string" || !phone.trim()) &&
    !normalizedCustomerId &&
    !(typeof email === "string" && email.trim())
  ) {
    errors.push("Customer phone is required.");
  }

  if (!isValidDate(quotation_date)) {
    errors.push("A valid quotation date is required (YYYY-MM-DD).");
  }

  if (project_start_date && !isValidDate(project_start_date)) {
    errors.push("Project start date must use YYYY-MM-DD format.");
  }

  if (valid_until && !isValidDate(valid_until)) {
    errors.push("Valid until date must use YYYY-MM-DD format.");
  }

  const allowedStatuses = [
    "Draft",
    "Sent",
    "Pending Approval",
    "Approved",
    "Rejected",
    "Expired",
    "Cancelled",
  ];

  const allowedApprovalStatuses = [
    "Not Required",
    "Pending",
    "Approved",
    "Rejected",
  ];

  if (status && !allowedStatuses.includes(status)) {
    errors.push("Invalid quotation status.");
  }

  if (
    approval_status &&
    !allowedApprovalStatuses.includes(approval_status)
  ) {
    errors.push("Invalid approval status.");
  }

  let duration = null;

  if (
    estimated_duration !== undefined &&
    estimated_duration !== null &&
    estimated_duration !== ""
  ) {
    duration = Number(estimated_duration);

    if (!Number.isFinite(duration) || duration < 0) {
      errors.push("Estimated duration must be a non-negative number.");
    }
  }

  if (
    duration !== null &&
    !["Days", "Weeks", "Months"].includes(duration_unit)
  ) {
    errors.push("Duration unit must be Days, Weeks, or Months.");
  }

  if (
    duration === null &&
    duration_unit &&
    !["Days", "Weeks", "Months"].includes(duration_unit)
  ) {
    errors.push("Invalid duration unit.");
  }

  const normalizedCurrency = String(currency || "LKR")
    .trim()
    .toUpperCase();

  if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
    errors.push("Currency must be a valid three-letter currency code.");
  }

  const discount = Number(discount_amount ?? 0);

  if (!Number.isFinite(discount) || discount < 0) {
    errors.push("Discount amount must be a non-negative number.");
  }

  if (!Array.isArray(items) || items.length === 0) {
    errors.push("At least one quotation item is required.");
  }

  let subtotal = 0;
  let totalTax = 0;
  const normalizedItems = [];

  if (Array.isArray(items)) {
    items.forEach((item, index) => {
      const itemName = String(item?.item_name || "").trim();
      const rawUnitPrice = item?.unit_price ?? item?.price;
      const rawPriceText =
        item?.price_text ??
        item?.unit_price_text ??
        item?.price_label ??
        null;
      const numericText = String(rawUnitPrice ?? "").trim();
      const priceText =
        typeof rawPriceText === "string" && rawPriceText.trim()
          ? rawPriceText.trim()
          : numericText && !Number.isFinite(Number(numericText))
            ? numericText
            : null;
      const unitPrice =
        priceText && !Number.isFinite(Number(numericText))
          ? 0
          : Number(numericText);
      const taxRate = Number(item?.tax_rate ?? 0);

      if (!itemName) {
        errors.push(`Item ${index + 1}: Select Service is required.`);
      }

      if (priceText && priceText.length > 500) {
        errors.push(
          `Item ${index + 1}: price text must be 500 characters or fewer.`
        );
      }

      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        errors.push(
          `Item ${index + 1}: unit price must be non-negative.`
        );
      }

      if (
        !Number.isFinite(taxRate) ||
        taxRate < 0 ||
        taxRate > 100
      ) {
        errors.push(
          `Item ${index + 1}: tax rate must be between 0 and 100.`
        );
      }

      if (
        itemName &&
        Number.isFinite(unitPrice) &&
        unitPrice >= 0 &&
        Number.isFinite(taxRate) &&
        taxRate >= 0 &&
        taxRate <= 100
      ) {
        const lineTax = (unitPrice * taxRate) / 100;
        const lineTotal = Number((unitPrice + lineTax).toFixed(2));

        subtotal += unitPrice;
        totalTax += lineTax;

        normalizedItems.push({
          item_name: itemName,
          description: item.description || null,
          technology: item.technology || null,
          website_type: item.website_type || null,
          hosting_domain: item.hosting_domain || null,
          unit_price: Number(unitPrice.toFixed(2)),
          price_text: priceText,
          tax_rate: Number(taxRate.toFixed(2)),
          line_total: lineTotal,
        });
      }
    });
  }

  if (discount > subtotal) {
    errors.push("Discount amount cannot exceed subtotal.");
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  subtotal = Number(subtotal.toFixed(2));
  totalTax = Number(totalTax.toFixed(2));

  const total = Number(
    (subtotal - discount + totalTax).toFixed(2)
  );
  const rawAdvancePayment =
    advance_payment_amount === undefined
      ? advance_payment ?? 0
      : advance_payment_amount;
  const advancePaymentAmount =
    rawAdvancePayment === "" ? 0 : Number(rawAdvancePayment);

  if (
    !Number.isFinite(advancePaymentAmount) ||
    advancePaymentAmount < 0 ||
    Math.abs(advancePaymentAmount * 100 - Math.round(advancePaymentAmount * 100)) >
      0.000001
  ) {
    errors.push(
      "Advance payment must be a non-negative amount with up to two decimals."
    );
  } else if (advancePaymentAmount > total) {
    errors.push("Advance payment cannot exceed the quotation total.");
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const startDate = project_start_date || quotation_date;

  const completionDate = addProjectDuration(
    startDate,
    duration,
    duration_unit
  );

  return {
    valid: true,
    items: normalizedItems,
    data: {
      quotation_number: quotation_number.trim(),
      customer_id: normalizedCustomerId,
      customer_name: customer_name?.trim() || null,
      company_name: company_name?.trim() || null,
      email: email?.trim() || null,
      phone: phone?.trim() || null,
      address: address?.trim() || null,
      city: city?.trim() || null,
      country: country?.trim() || null,
      tax_number: tax_number?.trim() || null,
      customer_notes: customer_notes?.trim() || null,
      quotation_date,
      project_start_date: startDate,
      estimated_duration: duration,
      duration_unit: duration_unit || null,
      estimated_completion_date: completionDate,
      valid_until: valid_until || null,
      currency: normalizedCurrency,
      subtotal,
      discount_amount: Number(discount.toFixed(2)),
      tax_amount: totalTax,
      total_amount: total,
      advance_payment_amount: Number(advancePaymentAmount.toFixed(2)),
      copy_from_quotation_id:
        copy_from_quotation_id !== undefined &&
        copy_from_quotation_id !== null &&
        copy_from_quotation_id !== ""
          ? Number(copy_from_quotation_id)
          : null,
      duplicate_from_quotation_id:
        duplicate_from_quotation_id !== undefined &&
        duplicate_from_quotation_id !== null &&
        duplicate_from_quotation_id !== ""
          ? Number(duplicate_from_quotation_id)
          : null,
      status:
        status === "Pending Approval" ? "Sent" : status || "Draft",
      approval_status: approval_status || "Not Required",
      notes: notes || null,
      terms_and_conditions: terms_and_conditions || null,
    },
  };
}

function sendValidationErrors(res, errors) {
  return res.status(400).json({
    success: false,
    message: "Quotation validation failed.",
    errors,
  });
}

// --------------------------------------------------
// Get quotation item options
// --------------------------------------------------

async function getQuotationItemOptions(req, res) {
  try {
    const services = await getActiveServices();

    return res.status(200).json({
      success: true,
      services,
    });
  } catch (error) {
    console.error("Get quotation item options error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to retrieve quotation item options.",
    });
  }
}

// --------------------------------------------------
// Get quotations with filters
// --------------------------------------------------

async function getQuotations(req, res) {
  try {
    const forInvoice = String(req.query.for_invoice || "").toLowerCase() === "true";
    if (
      forInvoice &&
      !["Admin", "Super Admin"].includes(req.user?.role)
    ) {
      return res.status(403).json({
        success: false,
        message: "Only administrators can list quotations for invoices.",
      });
    }

    const period =
      req.query.period === undefined || req.query.period === ""
        ? "all"
        : normalizePeriod(req.query.period);
    if (!period) {
      return res.status(400).json({
        success: false,
        message: "Invalid period. Allowed: all, 1w, 1m, 3m, 1y, 2y.",
      });
    }

    const {
      status,
      approval_status,
      search,
      from_date,
      to_date,
    } = req.query;

    const quotations = await getAllQuotations({
      period,
      status,
      approval_status,
      search,
      from_date,
      to_date,
      created_by: getQuotationOwnerId(req),
      for_invoice: forInvoice,
    });

    return res.status(200).json({
      success: true,
      count: quotations.length,
      quotations,
      period,
    });
  } catch (error) {
    console.error("Get quotations error:", error);

    return res.status(400).json({
      success: false,
      message: error.message || "Failed to retrieve quotations.",
    });
  }
}

// --------------------------------------------------
// Get one quotation
// --------------------------------------------------

async function getQuotation(req, res) {
  try {
    const quotationId = Number(req.params.id);

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    const quotation = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );

    if (!quotation) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    return res.status(200).json({
      success: true,
      quotation,
    });
  } catch (error) {
    console.error("Get quotation error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to retrieve quotation.",
    });
  }
}

async function getQuotationPdf(req, res) {
  if (!["Admin", "Super Admin"].includes(req.user?.role)) {
    return res.status(403).json({
      success: false,
      message: "Only administrators can download quotations.",
    });
  }

  const quotationId = Number(req.params.id);
  if (!Number.isInteger(quotationId) || quotationId <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid quotation ID.",
    });
  }

  try {
    const quotation = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );
    if (!quotation) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    if (quotation.approval_status !== "Approved") {
      return res.status(403).json({
        success: false,
        message: "This quotation must be approved before it can be downloaded.",
      });
    }

    const company = await getCompanySettings();
    const pdf = await createQuotationPdf(quotation, company || {});
    const filename = `${String(quotation.quotation_number || "quotation").replace(
      /[^A-Za-z0-9._-]/g,
      "_"
    )}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(pdf);
  } catch (error) {
    console.error("Generate quotation PDF error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to generate quotation PDF.",
    });
  }
}

// --------------------------------------------------
// Create quotation
// --------------------------------------------------

async function addQuotation(req, res) {
  try {
    const result = validateQuotationData(req.body);

    if (!result.valid) {
      return sendValidationErrors(res, result.errors);
    }

    if (
      result.data.status === "Rejected" ||
      (result.data.status === "Approved" &&
        req.user?.role !== "Super Admin")
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Only Super Admin can finalize a quotation as approved.",
      });
    }

    const userId = req.user?.user_id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authenticated user information is missing.",
      });
    }

    // Assign approval state from the authenticated role instead of trusting the submitted value.
    if (req.user.role === "Super Admin") {
      result.data.approval_status =
        result.data.status === "Approved" ? "Approved" : "Not Required";
    } else if (result.data.status === "Draft") {
      result.data.approval_status = "Not Required";
    } else {
      result.data.status = "Sent";
      result.data.approval_status = "Pending";
    }

    const quotationToCreate = {
      ...result.data,
      created_by: userId,
    };
    const quotationId = await createQuotationWithItems(
      quotationToCreate,
      result.items,
      {
        advancePaymentStatus:
          req.user.role === "Admin" ? "Pending" : "Verified",
      }
    );
    result.data.quotation_number = quotationToCreate.quotation_number;
    const advancePaymentAmount = Number(
      result.data.advance_payment_amount || 0
    );
    const advancePaymentStatus =
      req.user.role === "Admin" ? "Pending" : "Verified";
    const verifiedAdvanceAmount =
      advancePaymentStatus === "Verified" ? advancePaymentAmount : 0;
    const pendingAdvanceAmount =
      advancePaymentStatus === "Pending" ? advancePaymentAmount : 0;
    const quotationBalance = Number(
      Math.max(
        0,
        result.data.total_amount -
          verifiedAdvanceAmount -
          pendingAdvanceAmount
      ).toFixed(2)
    );

    await createAuditLog({
      userId,
      userRole: req.user.role,
      action: "Quotation Created",
      recordId: quotationId,
      details: `Created quotation ${result.data.quotation_number} for ${result.data.customer_name}.`,
    });

    if (result.data.approval_status === "Pending") {
      await writeNotifications(
        {
          title: "Quotation Pending Approval",
          message: `Quotation ${result.data.quotation_number} is waiting for your approval.`,
          type: "warning",
          referenceType: "quotation",
          referenceId: quotationId,
        },
        (notification) =>
          createNotificationsForRole("Super Admin", notification)
      );
    }

    return res.status(201).json({
      success: true,
      message: "Quotation created successfully.",
      quotation_id: quotationId,
      quotation_number: result.data.quotation_number,
      status: result.data.status,
      approval_status: result.data.approval_status,
      advance_payment_amount: advancePaymentAmount,
      amount_paid: verifiedAdvanceAmount,
      pending_payment_amount: pendingAdvanceAmount,
      balance_due: quotationBalance,
      remaining_amount: quotationBalance,
      available_payment_amount: quotationBalance,
      verified_remaining_amount: Number(
        Math.max(
          0,
          result.data.total_amount - verifiedAdvanceAmount
        ).toFixed(2)
      ),
      ...(advancePaymentAmount > 0
        ? {
            advance_payment_status: advancePaymentStatus,
          }
        : {}),
      totals: {
        subtotal: result.data.subtotal,
        discount_amount: result.data.discount_amount,
        tax_amount: result.data.tax_amount,
        total_amount: result.data.total_amount,
      },
    });
  } catch (error) {
    console.error("Create quotation error:", error);

    if (error.code === "CUSTOMER_IDENTITY_CONFLICT") {
      return res.status(409).json({
        success: false,
        message: error.message,
      });
    }

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "This quotation number already exists.",
      });
    }

    if (
      error.message === "Selected customer was not found." ||
      error.message === "Customer name is required." ||
      error.message === "Customer phone is required."
    ) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    if (error.code === "INVALID_ADVANCE_PAYMENT") {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    if (error.code === "QUOTATION_NUMBER_LOCK_TIMEOUT") {
      return res.status(503).json({
        success: false,
        message: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to create quotation.",
    });
  }
}

// --------------------------------------------------
// Copy quotation as a new customer-backed quotation
// --------------------------------------------------

async function copyQuotation(req, res) {
  const quotationId = Number(req.params.id);
  if (!Number.isInteger(quotationId) || quotationId <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid quotation ID.",
    });
  }

  try {
    const source = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );
    if (!source) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    const body = req.body || {};
    const copyData = {
      ...source,
      ...body,
      customer_name:
        body.customer_name ?? source.customer_name ?? source.clientName ?? null,
      company_name:
        body.company_name ??
        source.company_name ??
        source.customer_company ??
        null,
      email: body.email ?? source.email ?? source.customer_email ?? null,
      phone: body.phone ?? source.phone ?? source.customer_phone ?? null,
      address: body.address ?? source.address ?? source.customer_address ?? null,
      city: body.city ?? null,
      country: body.country ?? null,
      tax_number: body.tax_number ?? null,
      customer_notes: body.customer_notes ?? source.notes ?? null,
      quotation_number:
        body.quotation_number ||
        `${source.quotation_number || `QUO-${quotationId}`}-COPY`,
      quotation_date: body.quotation_date || source.quotation_date,
      items: body.items || source.items,
      status: body.status || "Draft",
      approval_status: "Not Required",
      copy_from_quotation_id: quotationId,
      duplicate_from_quotation_id: quotationId,
      customer_id: null,
      advance_payment_amount:
        body.advance_payment_amount ?? body.advance_payment ?? 0,
    };

    const result = validateQuotationData(copyData);
    if (!result.valid) {
      return sendValidationErrors(res, result.errors);
    }

    result.data.approval_status = "Not Required";
    result.data.status = "Draft";
    result.data.copy_from_quotation_id = quotationId;

    const quotationToCreate = {
      ...result.data,
      created_by: req.user.user_id,
    };
    const newQuotationId = await createQuotationWithItems(
      quotationToCreate,
      result.items,
      {
        advancePaymentStatus:
          req.user.role === "Admin" ? "Pending" : "Verified",
      }
    );
    result.data.quotation_number = quotationToCreate.quotation_number;

    await createAuditLog({
      userId: req.user.user_id,
      userRole: req.user.role,
      action: "Quotation Copied",
      recordId: newQuotationId,
      details: `Copied quotation ${source.quotation_number} as ${result.data.quotation_number}.`,
    });

    const copied = await getQuotationById(newQuotationId);
    return res.status(201).json({
      success: true,
      message: "Quotation copied successfully as a new customer record.",
      quotation_id: newQuotationId,
      quotation: copied,
    });
  } catch (error) {
    console.error("Copy quotation error:", error);
    if (error.code === "CUSTOMER_IDENTITY_CONFLICT") {
      return res.status(409).json({
        success: false,
        message: error.message,
      });
    }
    if (error.code === "INVALID_ADVANCE_PAYMENT") {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to copy quotation.",
    });
  }
}

// --------------------------------------------------
// Update quotation
// --------------------------------------------------

async function updateQuotation(req, res) {
  try {
    const quotationId = Number(req.params.id);

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    const ownerId = getQuotationOwnerId(req);
    const existing = await getQuotationById(quotationId, ownerId);

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    const result = validateQuotationData(req.body);

    if (!result.valid) {
      return sendValidationErrors(res, result.errors);
    }

    if (
      result.data.status === "Rejected" ||
      (result.data.status === "Approved" &&
        req.user?.role !== "Super Admin")
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Only Super Admin can finalize a quotation as approved.",
      });
    }

    // Preserve the approved state when Super Admin finalizes an edited quotation.
    if (req.user.role === "Super Admin" && result.data.status === "Approved") {
      result.data.approval_status = "Approved";
    } else if (
      ["Pending", "Approved", "Rejected"].includes(
        existing.approval_status
      )
    ) {
      result.data.approval_status = "Not Required";
    }

    const updated = await updateQuotationWithItems(
      quotationId,
      {
        ...result.data,
        created_by: existing.created_by,
        advance_payment_supplied:
          req.body?.advance_payment_amount !== undefined ||
          req.body?.advance_payment !== undefined,
      },
      result.items,
      ownerId,
      {
        advancePaymentStatus:
          req.user.role === "Admin" ? "Pending" : "Verified",
      }
    );

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Quotation Updated",
      recordId: quotationId,
      details: `Updated quotation ${result.data.quotation_number} for ${result.data.customer_name}.`,
    });

    return res.status(200).json({
      success: true,
      message: "Quotation updated successfully.",
      quotation_id: quotationId,
      status: result.data.status,
      approval_status: result.data.approval_status,
      quotation: updated,
      totals: {
        subtotal: result.data.subtotal,
        discount_amount: result.data.discount_amount,
        tax_amount: result.data.tax_amount,
        total_amount: result.data.total_amount,
      },
    });
  } catch (error) {
    console.error("Update quotation error:", error);

    if (error.code === "CUSTOMER_IDENTITY_CONFLICT") {
      return res.status(409).json({
        success: false,
        message: error.message,
      });
    }

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "This quotation number already exists.",
      });
    }

    if (
      error.message === "Selected customer was not found." ||
      error.message === "Customer name is required." ||
      error.message === "Customer phone is required."
    ) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update quotation.",
    });
  }
}

// --------------------------------------------------
// Delete quotation
// --------------------------------------------------

async function deleteQuotation(req, res) {
  try {
    const quotationId = Number(req.params.id);

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    const result = await deleteQuotationById(
      quotationId,
      getQuotationOwnerId(req),
      { cascadeLinkedInvoices: req.user?.role === "Super Admin" }
    );

    if (!result.deleted) {
      if (result.reason === "not_found") {
        return res.status(404).json({
          success: false,
          message: "Quotation not found.",
        });
      }

      if (result.reason === "linked_invoice") {
        return res.status(409).json({
          success: false,
          message:
            "This quotation cannot be deleted because an invoice is linked to it.",
        });
      }

      return res.status(400).json({
        success: false,
        message: "Quotation could not be deleted.",
      });
    }

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Quotation Deleted",
      recordId: quotationId,
      details: "Deleted quotation.",
    });

    return res.status(200).json({
      success: true,
      message:
        req.user?.role === "Super Admin"
          ? "Quotation, linked invoices, and related payment records deleted successfully."
          : "Quotation deleted successfully.",
    });
  } catch (error) {
    console.error("Delete quotation error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to delete quotation.",
    });
  }
}

// --------------------------------------------------
// Submit quotation for approval
// --------------------------------------------------

async function submitQuotationForApproval(req, res) {
  try {
    const quotationId = Number(req.params.id);

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    const quotation = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );

    if (!quotation) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    if (
      ["Approved", "Rejected", "Cancelled", "Expired"].includes(
        quotation.status
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "This quotation cannot be submitted for approval in its current status.",
      });
    }

    const [result] = await db.execute(
      `UPDATE quotations
       SET status = 'Sent',
           approval_status = 'Pending'
       WHERE quotation_id = ?
         AND approval_status <> 'Pending'
         ${req.user.role === "Super Admin" ? "" : "AND created_by = ?"}`,
      req.user.role === "Super Admin"
        ? [quotationId]
        : [quotationId, req.user.user_id]
    );

    if (result.affectedRows === 0) {
      return res.status(409).json({
        success: false,
        message: "This quotation is already pending approval.",
      });
    }

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Quotation Submitted for Approval",
      recordId: quotationId,
      details: `Submitted quotation ${quotation.quotation_number} for approval.`,
    });

    await writeNotifications(
      {
        title: "Quotation Pending Approval",
        message: `Quotation ${quotation.quotation_number} is waiting for your approval.`,
        type: "warning",
        referenceType: "quotation",
        referenceId: quotationId,
      },
      (notification) =>
        createNotificationsForRole("Super Admin", notification)
    );

    return res.status(200).json({
      success: true,
      message: "Quotation submitted for approval successfully.",
      quotation_id: quotationId,
      status: "Sent",
      approval_status: "Pending",
    });
  } catch (error) {
    console.error("Submit quotation for approval error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to submit quotation for approval.",
    });
  }
}

// --------------------------------------------------
// Super Admin: Approve quotation
// --------------------------------------------------

async function approveQuotation(req, res) {
  try {
    if (req.user?.role !== "Super Admin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can approve quotations.",
      });
    }

    const quotationId = Number(req.params.id);

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    const [result] = await db.execute(
      `UPDATE quotations
       SET status = 'Approved',
           approval_status = 'Approved'
       WHERE quotation_id = ?
         AND approval_status = 'Pending'`,
      [quotationId]
    );

    if (result.affectedRows === 0) {
      const quotation = await getQuotationById(quotationId);

      if (!quotation) {
        return res.status(404).json({
          success: false,
          message: "Quotation not found.",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Only quotations pending approval can be approved.",
      });
    }

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Quotation Approved",
      recordId: quotationId,
      details: "Approved quotation.",
    });

    await notifyQuotationCreator(quotationId, (quotation) => ({
      title: "Quotation Approved",
      message: `Your quotation ${quotation.quotation_number} has been approved.`,
      type: "success",
    }));

    return res.status(200).json({
      success: true,
      message: "Quotation approved successfully.",
      quotation_id: quotationId,
      status: "Approved",
      approval_status: "Approved",
    });
  } catch (error) {
    console.error("Approve quotation error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve quotation.",
    });
  }
}

// --------------------------------------------------
// Super Admin: Reject quotation
// --------------------------------------------------

async function rejectQuotation(req, res) {
  try {
    if (req.user?.role !== "Super Admin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can reject quotations.",
      });
    }

    // Require a rejection reason and keep it within the database field limit.
    const rejectionReason =
      typeof req.body?.rejection_reason === "string"
        ? req.body.rejection_reason.trim()
        : typeof req.body?.reason === "string"
          ? req.body.reason.trim()
          : "";

    if (!rejectionReason || rejectionReason.length > 2000) {
      return res.status(400).json({
        success: false,
        message:
          "A rejection reason is required and must be 2000 characters or fewer.",
      });
    }

    const quotationId = Number(req.params.id);

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    const [result] = await db.execute(
      `UPDATE quotations
       SET status = 'Rejected',
           approval_status = 'Rejected',
           rejection_reason = ?
       WHERE quotation_id = ?
         AND approval_status = 'Pending'`,
      [rejectionReason, quotationId]
    );

    if (result.affectedRows === 0) {
      const quotation = await getQuotationById(quotationId);

      if (!quotation) {
        return res.status(404).json({
          success: false,
          message: "Quotation not found.",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Only quotations pending approval can be rejected.",
      });
    }

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Quotation Rejected",
      recordId: quotationId,
      details: `Rejected quotation. Reason: ${rejectionReason}`,
    });

    await notifyQuotationCreator(quotationId, (quotation) => ({
      title: "Quotation Rejected",
      message: `Your quotation ${quotation.quotation_number} was rejected. Reason: ${rejectionReason}`,
      type: "error",
    }));

    return res.status(200).json({
      success: true,
      message: "Quotation rejected successfully.",
      quotation_id: quotationId,
      status: "Rejected",
      approval_status: "Rejected",
      rejection_reason: rejectionReason,
    });
  } catch (error) {
    console.error("Reject quotation error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to reject quotation.",
    });
  }
}

// --------------------------------------------------
// Update quotation status
// Draft and Sent only.
// --------------------------------------------------

async function updateQuotationWorkCompletion(req, res) {
  try {
    const quotationId = Number(req.params.id);
    const { completed } = req.body || {};

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    if (typeof completed !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "completed must be a boolean.",
      });
    }

    const result = await setQuotationWorkCompletion(
      quotationId,
      completed,
      req.user.user_id,
      getQuotationOwnerId(req)
    );

    if (!result.updated && result.reason === "not_found") {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    if (!result.updated && result.reason === "invoice_not_created") {
      return res.status(409).json({
        success: false,
        message:
          "Work can only be marked complete after an invoice has been created from this quotation.",
      });
    }

    const quotation = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );
    if (!quotation) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: completed
        ? "Quotation Work Marked Complete"
        : "Quotation Work Reopened",
      recordId: quotationId,
      details: completed
        ? `Marked quotation ${quotation.quotation_number} work complete.`
        : `Reopened work for quotation ${quotation.quotation_number}.`,
    });

    return res.status(200).json({
      success: true,
      message: completed
        ? "Quotation work marked complete."
        : "Quotation work marked incomplete.",
      quotation_id: quotationId,
      work_completed: quotation.work_completed,
      is_invoiced: quotation.is_invoiced,
      is_work_completed: quotation.is_work_completed,
      quotation,
    });
  } catch (error) {
    console.error("Update quotation work completion error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update quotation work completion.",
    });
  }
}

async function updateQuotationStatus(req, res) {
  try {
    const quotationId = Number(req.params.id);
    const { status } = req.body || {};

    const allowedStatuses = ["Draft", "Sent"];

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message:
          "Status must be Draft or Sent. Use approval endpoints for Approved or Rejected.",
      });
    }

    const quotation = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );

    if (!quotation) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    if (
      ["Approved", "Rejected", "Cancelled", "Expired"].includes(
        quotation.status
      ) ||
      quotation.approval_status === "Pending"
    ) {
      return res.status(409).json({
        success: false,
        message:
          "This quotation status cannot be changed through this endpoint.",
      });
    }

    await db.execute(
      `UPDATE quotations
       SET status = ?
       WHERE quotation_id = ?
         ${req.user.role === "Super Admin" ? "" : "AND created_by = ?"}`,
      req.user.role === "Super Admin"
        ? [status, quotationId]
        : [status, quotationId, req.user.user_id]
    );

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Quotation Status Updated",
      recordId: quotationId,
      details: `Changed quotation status from ${quotation.status} to ${status}.`,
    });

    return res.status(200).json({
      success: true,
      message: "Quotation status updated successfully.",
      quotation_id: quotationId,
      status,
    });
  } catch (error) {
    console.error("Update quotation status error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update quotation status.",
    });
  }
}

// --------------------------------------------------
// Customer: Update quotation response status
// --------------------------------------------------

async function updateCustomerQuotationStatus(req, res) {
  try {
    const quotationId = Number(req.params.id);
    const { customer_status: customerStatus } = req.body || {};

    const allowedStatuses = [
      "Not Sent",
      "Sent to Customer",
      "Customer Accepted",
      "Customer Rejected",
    ];

    if (!Number.isInteger(quotationId) || quotationId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid quotation ID.",
      });
    }

    if (!allowedStatuses.includes(customerStatus)) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid customer status. Allowed: Not Sent, Sent to Customer, Customer Accepted, Customer Rejected.",
      });
    }

    const quotation = await getQuotationById(
      quotationId,
      getQuotationOwnerId(req)
    );

    if (!quotation) {
      return res.status(404).json({
        success: false,
        message: "Quotation not found.",
      });
    }

    await db.execute(
      `UPDATE quotations
       SET customer_status = ?
       WHERE quotation_id = ?
         ${req.user.role === "Super Admin" ? "" : "AND created_by = ?"}`,
      req.user.role === "Super Admin"
        ? [customerStatus, quotationId]
        : [customerStatus, quotationId, req.user.user_id]
    );

    await createAuditLog({
      userId: req.user?.user_id,
      userRole: req.user?.role,
      action: "Customer Quotation Status Updated",
      recordId: quotationId,
      details: `Changed customer response status to ${customerStatus}.`,
    });

    return res.status(200).json({
      success: true,
      message: "Customer quotation status updated successfully.",
      quotation_id: quotationId,
      customer_status: customerStatus,
    });
  } catch (error) {
    console.error("Update customer quotation status error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update customer quotation status.",
    });
  }
}

// --------------------------------------------------
// Exports
// --------------------------------------------------

module.exports = {
  getQuotationItemOptions,
  getNextQuotationNumberPreview,
  getQuotations,
  getQuotation,
  getQuotationPdf,
  addQuotation,
  copyQuotation,
  updateQuotation,
  deleteQuotation,
  submitQuotationForApproval,
  approveQuotation,
  rejectQuotation,
  updateQuotationStatus,
  updateQuotationWorkCompletion,
  updateCustomerQuotationStatus, // Exported here
};