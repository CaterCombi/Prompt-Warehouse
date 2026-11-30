import test from "node:test";
import assert from "node:assert/strict";
import { filterOnHireAssets } from "../src/lib/salesRentals.ts";

test("includes On hire assets but excludes accessories, booked, and other statuses", () => {
  const assets = [
    { id: "1", status: "On hire", manufacturer: "RATIONAL" },
    { id: "2", status: " on HIRE ", manufacturer: "CaterCombi Accessory" },
    { id: "3", status: "Available", manufacturer: "RATIONAL" },
    { id: "4", status: "Booked", manufacturer: "RATIONAL" },
    { id: "5", status: "Reserved", manufacturer: "RATIONAL" },
    { id: "6", status: " on hire ", manufacturer: " catercombi accessory " },
  ];

  assert.deepEqual(filterOnHireAssets(assets), [assets[0]]);
});
