import assert from "node:assert/strict";
import test from "node:test";
import { comparePrices, isShopifyWebsiteVisible } from "../src/lib/shopify.ts";
import {
  isSalePriceColumn,
  parseSharePointSalePrice,
} from "../src/lib/sharepointPricing.ts";

test("price comparison treats values within the same penny as equal", () => {
  assert.equal(comparePrices(1200, 1200), false);
  assert.equal(comparePrices(1200, 1200.004), false);
  assert.equal(comparePrices(1200, 1200.01), true);
});

test("price comparison leaves missing prices unclassified", () => {
  assert.equal(comparePrices(null, 1200), null);
  assert.equal(comparePrices(1200, null), null);
  assert.equal(comparePrices(undefined, undefined), null);
});

test("price checks include only active products published on the Online Store", () => {
  const product = { status: "ACTIVE", publishedOnOnlineStore: true };
  assert.equal(isShopifyWebsiteVisible(product), true);
  assert.equal(isShopifyWebsiteVisible({ ...product, status: "DRAFT" }), false);
  assert.equal(isShopifyWebsiteVisible({ ...product, publishedOnOnlineStore: false }), false);
});

test("AMT Sale Price parsing accepts formatted currency values", () => {
  assert.equal(parseSharePointSalePrice(1250.5), 1250.5);
  assert.equal(parseSharePointSalePrice("£1,250.50"), 1250.5);
  assert.equal(parseSharePointSalePrice("(£1,250.50)"), -1250.5);
  assert.equal(parseSharePointSalePrice(""), null);
  assert.equal(parseSharePointSalePrice("not a price"), null);
});

test("AMT Sale Price lookup recognizes the asset-register column label", () => {
  assert.equal(isSalePriceColumn("Sale Price (Exc VAT)"), true);
  assert.equal(isSalePriceColumn("Sale Price (excluding VAT)"), true);
  assert.equal(isSalePriceColumn("Purchase Price"), false);
});
