const assert = require("node:assert/strict");
const test = require("node:test");
const { createCustomer } = require("../models/customerModel");

test("quotation edits can replace customer details and clear blank optional fields", async () => {
  const calls = [];
  const connection = {
    async execute(query, values) {
      calls.push({ query, values });
      if (query.startsWith("SELECT")) {
        return [[{ customer_id: 7, phone: "0771234567" }]];
      }
      return [{ affectedRows: 1 }];
    },
  };

  const customerId = await createCustomer(
    {
      customer_id: 7,
      customer_name: "Updated Customer",
      company_name: "",
      email: "",
      phone: "0771234567",
      address: "",
      city: "",
      country: "",
      tax_number: "",
      notes: "",
    },
    connection,
    { requirePhone: true, replaceEmptyValues: true }
  );

  assert.equal(customerId, 7);
  assert.deepEqual(calls[1].values, [
    "Updated Customer",
    null,
    null,
    "0771234567",
    null,
    null,
    null,
    null,
    null,
    7,
  ]);
});
