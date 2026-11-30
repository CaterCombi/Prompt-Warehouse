import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLowStockProducts,
  getSyncOverview,
  runSync,
} from "../src/lib/shopify.ts";

const originalEnv = {
  SHOPIFY_STORE_DOMAIN: process.env.SHOPIFY_STORE_DOMAIN,
  SHOPIFY_CLIENT_ID: process.env.SHOPIFY_CLIENT_ID,
  SHOPIFY_CLIENT_SECRET: process.env.SHOPIFY_CLIENT_SECRET,
};

function product(sku, id = sku, published = true, publishedOnOnlineStore = published) {
  return {
    id: `gid://shopify/Product/${id}`,
    title: `Product ${sku}`,
    status: "ACTIVE",
    publishedOnPublication: published,
    publishedOnOnlineStore,
    variants: { nodes: [{ sku }] },
  };
}

function mockShopify(
  products,
  mutations = [],
  publications = [{ id: "gid://shopify/Publication/1", name: "Online Store" }],
) {
  const originalFetch = globalThis.fetch;
  process.env.SHOPIFY_STORE_DOMAIN = "unit-test.myshopify.com";
  process.env.SHOPIFY_CLIENT_ID = "test-client";
  process.env.SHOPIFY_CLIENT_SECRET = "test-secret";

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/admin/oauth/access_token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: "test-access-token", expires_in: 3600 }),
      };
    }
    if (!url.endsWith("/graphql.json")) {
      throw new Error(`Unexpected Shopify request: ${url}`);
    }

    const { query } = JSON.parse(init.body);
    if (query.includes("query SyncShopContext")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            shop: { name: "Test shop", myshopifyDomain: "unit-test.myshopify.com" },
            publications: { nodes: publications },
          },
        }),
      };
    }
    if (query.includes("query SyncProducts")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            products: {
              nodes: products,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      };
    }
    if (query.includes("mutation PublishProduct") || query.includes("mutation UnpublishProduct")) {
      mutations.push(query);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            publishablePublish: { userErrors: [] },
            publishableUnpublish: { userErrors: [] },
          },
        }),
      };
    }
    throw new Error(`Unexpected Shopify GraphQL operation: ${query}`);
  };

  return () => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function asset(id, assetNumber, status, manufacturer, model = "CM", size = "61", fuel = "Electric") {
  return { id, assetNumber, status, manufacturer, model, size, fuel };
}

test("Catercombi accessories, including X367 Drain Pump, never create a Shopify mutation", async () => {
  const mutations = [];
  const restore = mockShopify([
    product("CAT-SINGULAR", "singular"),
    product("CAT-PLURAL", "plural", false),
    product("X367"),
  ], mutations);
  try {
    const assets = [
      asset("1", "CAT-SINGULAR", "Booked", "Catercombi Accessory"),
      asset("2", "CAT-PLURAL", "Available", "Catercombi Accessories"),
      asset("3", "X367", "Booked", "RATIONAL", "Drain Pump"),
    ];

    const overview = await getSyncOverview(assets);
    assert.equal(
      overview.rows.some((row) => ["CAT-SINGULAR", "CAT-PLURAL", "X367"].includes(row.assetNumber)),
      false,
    );

    const result = await runSync(assets);
    assert.equal(result.actions.some((action) => action.action === "unpublished"), false);
    assert.deepEqual(mutations, []);
  } finally {
    restore();
  }
});

test("stacked AMT assets stay out of Control Room results without changing the source register", async () => {
  const assets = [
    asset("base", "4111", "Available", "RATIONAL"),
    asset("component-a", "4112", "Available", "Convotherm", "Vent", "61", "Electric"),
    asset("component-b", "4113", "Cleaning", "RATIONAL"),
  ];
  const originalAssets = structuredClone(assets);
  const restore = mockShopify([
    product("4111", "4111"),
    product("4112", "4112"),
    product("4113", "4113"),
  ]);

  try {
    const overview = await getSyncOverview(assets);
    assert.equal(overview.rows.some((row) => ["4112", "4113"].includes(row.assetNumber)), false);
    assert.equal(overview.rows.some((row) => row.assetNumber === "4111"), true);

    const lowStock = buildLowStockProducts(assets);
    const rationalCm = lowStock.find(
      (item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
    );
    assert.ok(rationalCm);
    assert.equal(rationalCm.physicalStockCount, 1);
    assert.deepEqual(rationalCm.assetNumbers, ["4111"]);
    assert.equal(
      lowStock.some((item) =>
        item.assetNumbers.some((number) => ["4112", "4113"].includes(number)),
      ),
      false,
    );
    assert.equal(lowStock.some((item) => item.displaySection === "vents"), false);
    assert.deepEqual(assets, originalAssets);
  } finally {
    restore();
  }
});

test("AMT vent models across manufacturers appear in their own section with size and fuel preserved", () => {
  const variants = [
    ["Electrolux", "AOS Vent", "", "Electric"],
    ["Rational", "Combi Duo Vent", "61", "Electric"],
    ["Rational", "iCombi Ultravent", "XS", "Electric"],
    ["Rational", "iCombi Vent", "", "Electric"],
    ["Rational", "SCC UltraVent", "61", "Gas"],
    ["Rational", "SCC Ultravent Combi Duo", "61", "Electric"],
    ["Rational", "SCC WE UltraVent", "XS", "Electric"],
    ["Rational", "SCC WE UltraVent", "201", "Electric"],
    ["Rational", "SCC WE UltraVent Duo", "61", "Electric"],
    ["Rational", "SCC WE UltraVent Duo Plus", "", "Electric"],
    ["Rational", "SCC WE UltraVent Plus", "201", "Electric"],
    ["Rational", "SCC WE Vent", "", "Electric"],
    ["Rational", "SCCWE Ultravent", "", ""],
    ["Rational", "Ultra Vent - iCombi", "61", "Electric"],
    ["Rational", "Ultravent", "XS", "Electric"],
    ["Rational", "Ultravent Plus", "", "Electric"],
    ["CaterCombi Accessory", "Ultravent Plus", "", "Electric"],
    ["Rational", "Ultravent Plus Duo", "61", "Electric"],
    ["Convotherm", "Vent", "61", "Electric"],
  ];
  const assets = variants.map(([brand, model, size, fuel], index) =>
    asset(`vent-${index}`, `VENT-${index}`, "Available", brand, model, size, fuel),
  );
  assets.push(
    asset("vent-accessory", "VENT-ACCESSORY", "Available", "CaterCombi Accessory", "Vent Conversion Kit", "", "Electric"),
    asset("vent-unox", "VENT-UNOX", "Available", "Unox", "Vent XEVHC - HC11", "", "Electric"),
  );
  assets.push(asset("xs-equipment", "XS-1", "Available", "RATIONAL", "SCC WE", "XS", "Electric"));

  const products = buildLowStockProducts(assets);

  const matchingProducts = products.filter((product) =>
    variants.some(([brand, model]) => product.brand === brand && product.model === model),
  );
  assert.equal(new Set(matchingProducts.map((product) => product.key)).size, matchingProducts.length);
  assert.equal(new Set(matchingProducts.map((product) => product.model)).size, 17);

  for (const [index, [brand, model, size, fuel]] of variants.entries()) {
    const product = products.find(
      (item) =>
        item.brand === brand &&
        item.model === model &&
        item.shopifySize === "XS" &&
        item.amtSize === size &&
        item.fuel === (fuel === "Electric" ? "E" : fuel === "Gas" ? "G" : ""),
    );
    assert.ok(product, `${brand} ${model} should appear in the Vents section`);
    assert.equal(product.displaySection, "vents");
    assert.equal(product.physicalStockCount, 1);
    assert.deepEqual(product.assetNumbers, [`VENT-${index}`]);
  }

  assert.equal(
    products.some((product) => ["Vent Conversion Kit", "Vent XEVHC - HC11"].includes(product.model) && product.displaySection === "vents"),
    false,
  );
  const standardXs = products.find(
    (product) => product.model === "SCC WE" && product.shopifySize === "XS",
  );
  assert.equal(standardXs?.displaySection, "size");
});

test("refined Rational choices stay distinct and group AMT electric phases as electric", () => {
  const products = buildLowStockProducts([
    asset("si-e3", "SI-E3", "Available", "RATIONAL", "SCC WE SI", "61", "E - 3"),
    asset("si-e1", "SI-E1", "Reserved", "RATIONAL", "SCC WE SI", "61", "E - 1"),
    asset("si-xs", "SI-XS", "Available", "RATIONAL", "SCC WE SI", "XS", "E - 1"),
    asset("scc-we", "SCC-WE", "Available", "RATIONAL", "SCC WE", "61", "E - 3"),
  ]);

  const si61 = products.find(
    (item) => item.model === "SCC WE SI" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
  );
  const siXs = products.find(
    (item) => item.model === "SCC WE SI" && item.shopifySize === "XS" && item.fuel === "E",
  );
  const sccWe61 = products.find(
    (item) => item.model === "SCC WE" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
  );

  assert.equal(si61?.physicalStockCount, 2);
  assert.deepEqual(si61?.assetNumbers, ["SI-E1", "SI-E3"]);
  assert.equal(siXs?.physicalStockCount, 1);
  assert.deepEqual(siXs?.assetNumbers, ["SI-XS"]);
  assert.equal(sccWe61?.physicalStockCount, 1);
  assert.deepEqual(sccWe61?.assetNumbers, ["SCC-WE"]);
});

test("Control Room low-stock counts the defined in-building AMT statuses", () => {
  const includedStatuses = [
    "Available",
    "Priority",
    "Cleaning",
    "On the Bay",
    "Refurbishment",
    "Reserved",
  ];

  for (const [index, status] of includedStatuses.entries()) {
    const assetNumber = `IN-${index + 1}`;
    const products = buildLowStockProducts([
      asset(String(index + 1), assetNumber, status, "RATIONAL"),
    ]);
    const combination = products.find(
      (item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
    );

    assert.ok(combination, `expected ${status} to remain in the low-stock results`);
    assert.equal(combination.physicalStockCount, 1, `${status} should count as in-building stock`);
    assert.deepEqual(combination.assetNumbers, [assetNumber]);
  }
});

test("Control Room low-stock does not count non-building statuses as physical stock", () => {
  for (const status of ["Booked", "On Hire", "Sold", "Purchased"]) {
    const products = buildLowStockProducts([
      asset(`non-building-${status}`, `OUT-${status}`, status, "RATIONAL"),
    ]);
    const combination = products.find(
      (item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
    );

    assert.ok(combination, `expected ${status} to remain represented as a zero-stock combination`);
    assert.equal(combination.physicalStockCount, 0, `${status} should not count as in-building stock`);
    assert.deepEqual(combination.assetNumbers, []);
  }
});

test("variants with at most two in-building assets appear as low stock", () => {
  const products = buildLowStockProducts([
    asset("1", "RES-1", "Reserved", "RATIONAL"),
    asset("2", "CLEAN-1", "Cleaning", "RATIONAL"),
  ]);

  const combination = products.find(
    (item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
  );
  assert.ok(combination);
  assert.equal(combination.physicalStockCount, 2);
  assert.deepEqual(combination.assetNumbers, ["CLEAN-1", "RES-1"]);
});

test("more than two refurbishment assets exclude that model-size-fuel variant from low stock", () => {
  const products = buildLowStockProducts([
    asset("ref-1", "REF-1", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("ref-2", "REF-2", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("ref-3", "REF-3", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("gas-1", "GAS-1", "Available", "RATIONAL", "CM", "61", "Gas"),
    asset("large-1", "LARGE-1", "Reserved", "RATIONAL", "CM", "101", "Electric"),
  ]);

  assert.equal(
    products.some((item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "E"),
    false,
  );
  assert.equal(
    products.find((item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "G")?.physicalStockCount,
    1,
  );
  assert.equal(
    products.find((item) => item.model === "CM" && item.shopifySize === "10 x 1/1" && item.fuel === "E")?.physicalStockCount,
    1,
  );
});

test("Reserved combi ovens and vents are publishable while Booked stays unavailable", async () => {
  const mutations = [];
  const restore = mockShopify([
    product("RES-OVEN", "reserved-oven", false),
    product("RES-SI", "reserved-si", false),
    product("RES-VENT", "reserved-vent", false),
    product("RES-OTHER", "reserved-other", true),
    product("BOOK-OVEN", "booked-oven", true),
  ], mutations);
  const assets = [
    asset("reserved-oven-id", "RES-OVEN", "Reserved", "RATIONAL", "CM", "61", "Electric"),
    asset("reserved-si-id", "RES-SI", "Reserved", "RATIONAL", "SCC WE SI", "61", "E - 3"),
    asset("reserved-vent-id", "RES-VENT", "Reserved", "Electrolux", "AOS Vent", "", "Electric"),
    asset("reserved-other-id", "RES-OTHER", "Reserved", "Convotherm", "Gourmet", "61", "Electric"),
    asset("booked-oven-id", "BOOK-OVEN", "Booked", "RATIONAL", "CM", "61", "Electric"),
  ];

  try {
    const lowStock = buildLowStockProducts(assets);
    const ovenStock = lowStock.find(
      (item) => item.model === "CM" && item.shopifySize === "6 x 1/1" && item.fuel === "E",
    );
    const ventStock = lowStock.find(
      (item) => item.model === "AOS Vent" && item.brand === "Electrolux",
    );
    assert.equal(ovenStock?.physicalStockCount, 1);
    assert.deepEqual(ovenStock?.assetNumbers, ["RES-OVEN"]);
    assert.equal(ventStock?.physicalStockCount, 1);
    assert.deepEqual(ventStock?.assetNumbers, ["RES-VENT"]);

    const overview = await getSyncOverview(assets);
    const actionFor = (assetNumber) =>
      overview.rows.find((row) => row.assetNumber === assetNumber)?.action;
    assert.equal(actionFor("RES-OVEN"), "publish");
    assert.equal(actionFor("RES-SI"), "publish");
    assert.equal(actionFor("RES-VENT"), "publish");
    assert.equal(actionFor("RES-OTHER"), "unpublish");
    assert.equal(actionFor("BOOK-OVEN"), "unpublish");
    assert.equal(overview.summary.amtAvailable, 3);
    assert.equal(overview.summary.amtBooked, 1);
    assert.equal(overview.summary.needsPublish, 3);
    assert.equal(overview.summary.needsUnpublish, 2);

    const syncResult = await runSync(assets);
    const appliedActionFor = (assetId) =>
      syncResult.actions.find((action) => action.key.includes(assetId))?.action;
    assert.equal(appliedActionFor("reserved-oven-id"), "published");
    assert.equal(appliedActionFor("reserved-si-id"), "published");
    assert.equal(appliedActionFor("reserved-vent-id"), "published");
    assert.equal(appliedActionFor("reserved-other-id"), "unpublished");
    assert.equal(appliedActionFor("booked-oven-id"), "unpublished");
    assert.equal(mutations.filter((query) => query.includes("mutation PublishProduct")).length, 3);
    assert.equal(mutations.filter((query) => query.includes("mutation UnpublishProduct")).length, 2);
  } finally {
    restore();
  }
});

test("Refurbishment website gaps count an exact-SKU listing published online even if the sync channel differs", async () => {
  const restore = mockShopify(
    [product("REF-ZERO", "zero-stock", false, true)],
    [],
    [
      { id: "gid://shopify/Publication/1", name: "Replit" },
      { id: "gid://shopify/Publication/2", name: "Online Store" },
    ],
  );
  const assets = [
    asset("ref-zero", "REF-ZERO", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
  ];

  try {
    const overview = await getSyncOverview(assets);
    assert.equal(overview.publicationName, "Replit", "the existing sync publication is unchanged");
    assert.deepEqual(
      overview.refurbishmentWebsiteGaps,
      [],
      "an active Online Store listing counts even though its inventory quantity is irrelevant",
    );
  } finally {
    restore();
  }
});

test("Refurbishment website gaps include only RATIONAL and group by model, size, and fuel", async () => {
  const restore = mockShopify([
    product("REF-HIDDEN", "hidden-refurb", false),
    product("REF-VISIBLE", "visible-refurb", true),
    product("CMP-REF-HIDDEN", "hidden-cmp-refurb", false),
  ]);
  const assets = [
    asset("ref-1", "REF-1", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("ref-2", "REF-2", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("ref-hidden", "REF-HIDDEN", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("ref-visible", "REF-VISIBLE", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("ref-gas", "REF-GAS", "Refurbishment", "RATIONAL", "CM", "61", "Gas"),
    asset("cmp-ref-3", "CMP-REF-3", "Refurbishment", "RATIONAL", "CMP", "61", "Electric"),
    asset("cmp-ref-hidden", "CMP-REF-HIDDEN", "Refurbishment", "RATIONAL", "CMP", "61", "Electric"),
    asset("available", "AVAILABLE-1", "Available", "RATIONAL", "CM", "61", "Electric"),
    asset("booked", "BOOKED-1", "Booked", "RATIONAL", "CM", "61", "Electric"),
    asset("stacked-a", "4112", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("stacked-b", "4113", "Refurbishment", "RATIONAL", "CM", "61", "Electric"),
    asset("accessory", "REF-ACCESSORY", "Refurbishment", "Catercombi Accessory", "CM", "61", "Electric"),
    asset("other-brand", "OTHER-BRAND-REF", "Refurbishment", "Convotherm", "Gourmet", "10", "Electric"),
  ];

  try {
    const overview = await getSyncOverview(assets);
    assert.deepEqual(overview.refurbishmentWebsiteGaps, [
      {
        key: '["rational","cm","61","gas"]',
        manufacturer: "RATIONAL",
        model: "CM",
        size: "61",
        fuel: "Gas",
        missingAssetNumbers: ["REF-GAS"],
        hiddenAssetNumbers: [],
      },
      {
        key: '["rational","cmp","61","electric"]',
        manufacturer: "RATIONAL",
        model: "CMP",
        size: "61",
        fuel: "Electric",
        missingAssetNumbers: ["CMP-REF-3"],
        hiddenAssetNumbers: ["CMP-REF-HIDDEN"],
      },
    ]);
    assert.equal(
      overview.refurbishmentWebsiteGaps.some((gap) => gap.model === "CM" && gap.fuel === "Electric"),
      false,
      "a visible listing for the same model, size, and fuel suppresses a misleading model gap",
    );
    assert.equal(
      overview.rows.some((row) => ["REF-1", "REF-2", "REF-GAS", "CMP-REF-3"].includes(row.assetNumber)),
      false,
      "unlisted Refurbishment assets stay out of the Shopify sync queue",
    );
  } finally {
    restore();
  }
});