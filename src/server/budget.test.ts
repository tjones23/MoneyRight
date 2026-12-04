import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./db";
import { createFirstAdmin, createInvite, redeemInvite, type Ctx } from "./accounts";
import {
  budgetChoices,
  budgetContext,
  deleteBudgetLine,
  homeState,
  listBudgetLines,
  saveBudgetLine,
  saveHomeState,
  setBudgetChoices,
  type BudgetLineInput,
} from "./budget";
import { forecastSavings, saveForecastSettings } from "./planning";
import { deleteFinancialData } from "./my-data";

const T0 = Date.UTC(2026, 11, 3, 18);
let ctx: Ctx;
let alex: number;
let sam: number;

/** An account with a transaction, inserted directly. */
function accountWithTxn(userId: number, name: string, cents: number) {
  const account = Number(
    ctx.db
      .prepare("INSERT INTO accounts (user_id, name, institution_name, kind, created_at) VALUES (?, ?, 'Bank', 'cash', ?)")
      .run(userId, name, T0).lastInsertRowid,
  );
  const txn = Number(
    ctx.db
      .prepare("INSERT INTO transactions (account_id, external_id, day, amount_cents, name) VALUES (?, ?, '2026-12-01', ?, ?)")
      .run(account, randomBytes(4).toString("hex"), cents, name).lastInsertRowid,
  );
  return { account, txn };
}

const gym: BudgetLineInput = {
  name: "Gym",
  kind: "expense",
  mode: "fixed",
  amountCents: 11000,
  frequency: "monthly",
  dueDay: 1,
  autopay: true,
  terms: ["Gym", "Planet"],
  accountId: null,
  statementCloseDay: null,
  seasonal: "none",
};

beforeEach(async () => {
  ctx = { db: openDatabase(":memory:"), key: randomBytes(32) };
  alex = await createFirstAdmin(ctx.db, { username: "alex", displayName: "Alex", password: "a long enough password" }, T0);
  sam = await redeemInvite(ctx.db, createInvite(ctx.db, alex, "", T0), { username: "sam", displayName: "Sam", password: "another long password" }, T0);
});

describe("budget lines", () => {
  it("saves, edits and deletes a person's own lines only", () => {
    const id = saveBudgetLine(ctx.db, alex, gym, T0);
    expect(listBudgetLines(ctx.db, alex)).toEqual([{ ...gym, id }]);
    expect(listBudgetLines(ctx.db, sam)).toEqual([]);
    expect(() => saveBudgetLine(ctx.db, sam, { ...gym, name: "Mine now" }, T0, id)).toThrow("doesn't exist");
    saveBudgetLine(ctx.db, alex, { ...gym, amountCents: 12000 }, T0, id);
    expect(listBudgetLines(ctx.db, alex)[0].amountCents).toBe(12000);
    deleteBudgetLine(ctx.db, sam, id);
    expect(listBudgetLines(ctx.db, alex)).toHaveLength(1);
    deleteBudgetLine(ctx.db, alex, id);
    expect(listBudgetLines(ctx.db, alex)).toHaveLength(0);
  });

  it("won't point a line at someone else's account", () => {
    const { account } = accountWithTxn(sam, "Sam's checking", 100);
    expect(() => saveBudgetLine(ctx.db, alex, { ...gym, accountId: account }, T0)).toThrow("doesn't exist");
  });
});

describe("choices made by hand", () => {
  it("places, leaves out and resets a person's own transactions on their own lines", () => {
    const line = saveBudgetLine(ctx.db, alex, gym, T0);
    const mine = accountWithTxn(alex, "Checking", 4500);
    const theirs = accountWithTxn(sam, "Checking", 4500);
    setBudgetChoices(ctx.db, alex, [{ transactionId: mine.txn, lineId: line }]);
    expect(budgetContext(ctx.db, alex, "2026-12-03").assignment.get(mine.txn)).toBe(line);
    setBudgetChoices(ctx.db, alex, [{ transactionId: mine.txn, lineId: null }]);
    expect(budgetChoices(ctx.db, alex).get(mine.txn)).toBeNull();
    setBudgetChoices(ctx.db, alex, [{ transactionId: mine.txn, lineId: undefined }]);
    expect(budgetChoices(ctx.db, alex).size).toBe(0);
    expect(() => setBudgetChoices(ctx.db, sam, [{ transactionId: mine.txn, lineId: null }])).toThrow("doesn't exist");
    expect(() => setBudgetChoices(ctx.db, alex, [{ transactionId: theirs.txn, lineId: line }])).toThrow("doesn't exist");
    const samLine = saveBudgetLine(ctx.db, sam, gym, T0);
    expect(() => setBudgetChoices(ctx.db, alex, [{ transactionId: mine.txn, lineId: samLine }])).toThrow("doesn't exist");
  });

  it("forgets choices with their line", () => {
    const line = saveBudgetLine(ctx.db, alex, gym, T0);
    const { txn } = accountWithTxn(alex, "Checking", 4500);
    setBudgetChoices(ctx.db, alex, [{ transactionId: txn, lineId: line }]);
    deleteBudgetLine(ctx.db, alex, line);
    expect(budgetChoices(ctx.db, alex).size).toBe(0);
  });
});

describe("the forecast and the budget", () => {
  it("takes monthly savings from the budget once there is one, unless told otherwise", () => {
    expect(forecastSavings(ctx.db, alex, "2026-12-03").source).toBe("measured");
    saveBudgetLine(ctx.db, alex, { ...gym, name: "Pay", kind: "income", amountCents: 500000, terms: ["Payroll"] }, T0);
    saveBudgetLine(ctx.db, alex, gym, T0);
    const s = forecastSavings(ctx.db, alex, "2026-12-03");
    expect(s.source).toBe("budget");
    expect(s.cents).toBe(500000 - 11000);
    saveForecastSettings(ctx.db, alex, { investmentReturnBps: 500, monthlySavingsCents: 1000, savingsSource: "fixed" }, T0);
    expect(forecastSavings(ctx.db, alex, "2026-12-03")).toMatchObject({ source: "fixed", cents: 1000, budgetCents: 489000 });
  });
});

describe("removing financial data", () => {
  it("takes the budget with it", async () => {
    saveBudgetLine(ctx.db, alex, gym, T0);
    saveHomeState(ctx.db, alex, "MN");
    await deleteFinancialData(ctx, { plaid: null }, alex, T0);
    expect(listBudgetLines(ctx.db, alex)).toEqual([]);
    expect(homeState(ctx.db, alex)).toBeNull();
  });
});
