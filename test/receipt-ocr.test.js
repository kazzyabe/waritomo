import assert from "node:assert/strict";
import { test } from "node:test";
import { findReceiptAmount } from "../public/receipt-ocr.js";

test("reads the total separately from subtotals, tax and change", () => {
  const text = "小 計 ¥2,500\n合 計\n￥２，８２２\n内消費税 ¥322\nお預り ¥3,000\nお釣り ¥178";
  assert.deepEqual(findReceiptAmount(text), { amount: 2822, ambiguous: false });
});

test("leaves conflicting totals from multiple receipts for manual entry", () => {
  const text = "合 計 ￥2,822\n合 計 ￥4,320\nクレジット 4,320";
  assert.deepEqual(findReceiptAmount(text), { amount: null, ambiguous: true });
});

test("does not guess an amount from tax, points or a badly damaged number", () => {
  const text = "合 計 ￥2,8ぢ22\n小計 ￥2,822\n(内消費税額 ￥251)\n利用可能ポイント 3,189P";
  assert.deepEqual(findReceiptAmount(text), { amount: null, ambiguous: false });
});
