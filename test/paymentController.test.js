const assert = require("node:assert/strict");
const test = require("node:test");
const paymentModel = require("../models/paymentModel");
const { addPayment } = require("../controllers/paymentController");

test("payment can be submitted without a slip and stores a null slip path", async () => {
  const originalCreatePendingPayment = paymentModel.createPendingPayment;
  let savedPayment;
  paymentModel.createPendingPayment = async (payment) => {
    savedPayment = payment;
    return 17;
  };

  const response = {
    statusCode: null,
    body: null,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  try {
    await addPayment(
      {
        body: {
          invoice_id: "3",
          payment_date: "2026-12-03",
          amount: "250.00",
          payment_method: "Cash",
        },
        user: { user_id: 2, role: "Super Admin" },
      },
      response
    );
  } finally {
    paymentModel.createPendingPayment = originalCreatePendingPayment;
  }

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.payment_id, 17);
  assert.equal(savedPayment.paymentSlip, null);
});
