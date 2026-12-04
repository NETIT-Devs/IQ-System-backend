function normalizeInvoiceItemPrice(item) {
  const rawPrice = item?.unit_price ?? item?.price;
  const rawPriceText = item?.price_text ?? item?.unit_price_text;
  const priceText =
    typeof rawPriceText === "string" && rawPriceText.trim()
      ? rawPriceText.trim()
      : typeof rawPrice === "string" &&
          rawPrice.trim() &&
          !Number.isFinite(Number(rawPrice))
        ? rawPrice.trim()
        : null;
  const hasRawPrice =
    rawPrice !== undefined &&
    rawPrice !== null &&
    !(typeof rawPrice === "string" && !rawPrice.trim());

  if (
    (!hasRawPrice && !priceText) ||
    (rawPriceText !== undefined &&
      rawPriceText !== null &&
      typeof rawPriceText !== "string") ||
    (priceText && priceText.length > 255)
  ) {
    return null;
  }

  const numericPrice =
    priceText && !Number.isFinite(Number(rawPrice)) ? 0 : Number(rawPrice);
  if (!Number.isFinite(numericPrice) || numericPrice < 0) {
    return null;
  }

  return {
    unitPrice: numericPrice,
    priceText,
  };
}

module.exports = { normalizeInvoiceItemPrice };
