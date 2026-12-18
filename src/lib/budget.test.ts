import { describe, expect, it } from "vitest";
import {
  assign,
  budgetedSavings,
  cardPaymentWindow,
  BudgetContext,
  buildMonth,
  cashEvents,
  dayIn,
  addMonths,
  monthlyCents,
  periodFor,
  planFor,
  regionFor,
  seasonalCurve,
  type BudgetLine,
  type BudgetTxn,
} from "./budget";

const CHECKING = 1;
const CARD = 2;
const TODAY = "2026-12-03";

let nextId = 1;
function txn(day: string, cents: number, name: string, more: Partial<BudgetTxn> = {}): BudgetTxn {
  return {
    id: nextId++,
    accountId: CHECKING,
    day,
    amountCents: cents,
    name,
    merchant: null,
    category: cents < 0 ? "INCOME" : "GENERAL_SERVICES",
    categoryDetailed: null,
    pending: false,
    ...more,
  };
}

function line(id: number, more: Partial<BudgetLine>): BudgetLine {
  return {
    id,
    name: `Line ${id}`,
    kind: "expense",
    mode: "fixed",
    amountCents: 0,
    frequency: "monthly",
    dueDay: null,
    autopay: false,
    terms: [],
    accountId: null,
    statementCloseDay: null,
    seasonal: "none",
    ...more,
  };
}

const MORTGAGE = line(1, { name: "Mortgage", amountCents: 371399, dueDay: 1, terms: ["Rocket"], autopay: true });
const GYM = line(2, { name: "Gym", amountCents: 11000, dueDay: 1, terms: ["Gym"] });
const HEALTH = line(3, { name: "Health", amountCents: 41639, dueDay: 28, terms: ["Health"] });
const CHASE = line(4, { name: "Chase", mode: "card", amountCents: 140000, accountId: CARD, dueDay: 16, seasonal: "holiday" });
const ENERGY = line(5, { name: "Electric & Gas", mode: "variable", amountCents: 15000, dueDay: 20, terms: ["Energy"], seasonal: "electric_gas" });
const TRASH = line(6, { name: "Trash", amountCents: 6600, frequency: "quarterly", terms: ["Trash"] });
const SALARY = line(7, { name: "Salary", kind: "income", amountCents: 579436, terms: ["Payroll"] });
const LINES = [MORTGAGE, GYM, HEALTH, CHASE, ENERGY, TRASH, SALARY];

/** Fourteen months up to today: bills on checking, the card's spending and its payment, a heating-season energy bill. */
function history(): BudgetTxn[] {
  nextId = 1;
  const txns: BudgetTxn[] = [];
  const energy = [240, 215, 170, 120, 100, 130, 165, 160, 125, 110, 160, 220]; // Jan…Dec, dollars
  for (let k = -13; k <= 0; k++) {
    const m = addMonths("2026-12", k);
    const mi = Number(m.slice(5)) - 1;
    txns.push(txn(`${m}-01`, 371399, "ROCKET MORTGAGE ACH"));
    if (k < 0) {
      txns.push(txn(`${m}-01`, 11000, "PLANET GYM"));
      txns.push(txn(`${m}-15`, -289718, "ACME PAYROLL"));
      txns.push(txn(dayIn(m, 31), -289718, "ACME PAYROLL"));
      txns.push(txn(`${m}-20`, energy[mi] * 100, "CITY ENERGY"));
      txns.push(txn(`${m}-28`, 41639, "BLUE HEALTH PREMIUM", { accountId: CARD }));
      // Card spending: about $1,300, more in December.
      const spend = mi === 11 ? 170000 : 130000;
      txns.push(txn(`${m}-05`, spend / 2, "GROCER", { accountId: CARD, category: "FOOD_AND_DRINK" }));
      txns.push(txn(`${m}-18`, spend / 2, "STORE", { accountId: CARD, category: "GENERAL_MERCHANDISE" }));
      if (mi % 3 === 0) txns.push(txn(`${m}-10`, 6600, "COUNTY TRASH"));
    }
    // Paying last month's card on the 16th: out of checking, into the card.
    if (k > -13 && `${m}-16` <= TODAY) {
      const pay = { category: "LOAN_PAYMENTS", categoryDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" };
      txns.push(txn(`${m}-16`, 100000, "CHASE PAYMENT", pay));
      txns.push(txn(`${m}-16`, -100000, "PAYMENT THANK YOU", { ...pay, accountId: CARD }));
    }
  }
  // A refund on the card, and a one-off on it to leave out by hand.
  txns.push(txn("2026-11-10", -5000, "STORE REFUND", { accountId: CARD, category: "GENERAL_MERCHANDISE" }));
  return txns.filter((t) => t.day <= TODAY);
}

function context(manual = new Map<number, number | null>(), lines = LINES, txns = history()) {
  return new BudgetContext(lines, txns, manual, "cold", TODAY);
}

describe("matching", () => {
  it("counts a bill charged to the card toward its own line, not the card's", () => {
    const txns = history();
    const a = assign(LINES, txns, new Map());
    const health = txns.find((t) => t.name.includes("HEALTH"))!;
    const grocer = txns.find((t) => t.name === "GROCER")!;
    expect(a.get(health.id)).toBe(HEALTH.id);
    expect(a.get(grocer.id)).toBe(CHASE.id);
  });

  it("never counts a payment to the card as card spending, but does count a refund against it", () => {
    const txns = history();
    const a = assign(LINES, txns, new Map());
    expect(a.has(txns.find((t) => t.name === "PAYMENT THANK YOU")!.id)).toBe(false);
    expect(a.get(txns.find((t) => t.name === "STORE REFUND")!.id)).toBe(CHASE.id);
  });

  it("only takes money in for income and money out for bills", () => {
    const txns = [txn("2026-11-15", -100, "PAYROLL"), txn("2026-11-15", 100, "PAYROLL FEE")];
    const a = assign([SALARY], txns, new Map());
    expect(a.get(txns[0].id)).toBe(SALARY.id);
    expect(a.has(txns[1].id)).toBe(false);
  });

  it("prefers the longest matching word", () => {
    const gas = line(10, { terms: ["Gas"] });
    const both = line(11, { terms: ["Gas & Electric"] });
    const t = txn("2026-11-02", 9000, "PG Gas & Electric");
    expect(assign([gas, both], [t], new Map()).get(t.id)).toBe(both.id);
  });

  it("lets a choice made by hand win: moved to another line, or left out", () => {
    const txns = history();
    const store = txns.find((t) => t.name === "STORE" && t.day.startsWith("2026-11"))!;
    const grocer = txns.find((t) => t.name === "GROCER" && t.day.startsWith("2026-11"))!;
    const a = assign(LINES, txns, new Map([[store.id, GYM.id], [grocer.id, null]]));
    expect(a.get(store.id)).toBe(GYM.id);
    expect(a.has(grocer.id)).toBe(false);
  });
});

describe("the month", () => {
  it("shows a bill paid from checking as paid, with the day", () => {
    const plan = planFor(context(), MORTGAGE, "2026-12");
    expect(plan.status).toBe("paid");
    expect(plan.paidDay).toBe("2026-12-01");
  });

  it("calls a tracked bill overdue a couple of days after its due day, and due soon before", () => {
    expect(planFor(context(), GYM, "2026-12").status).toBe("overdue");
    expect(planFor(context(), ENERGY, "2026-12").status).toBe("upcoming");
    const ctx = new BudgetContext(LINES, history(), new Map(), "cold", "2026-12-18");
    expect(planFor(ctx, ENERGY, "2026-12").status).toBe("due_soon");
  });

  it("calls a line nothing can match untracked, not overdue", () => {
    const loose = line(20, { name: "Spotify", amountCents: 1400, dueDay: 1 });
    expect(planFor(context(new Map(), [...LINES, loose]), loose, "2026-12").status).toBe("untracked");
  });

  it("keeps expecting the rest of twice-monthly pay after the first half", () => {
    const ctx = new BudgetContext(LINES, history().concat(txn("2026-12-15", -289718, "ACME PAYROLL")), new Map(), "cold", "2026-12-16");
    const plan = planFor(ctx, SALARY, "2026-12");
    expect(plan.actualCents).toBe(289718);
    expect(plan.expectedCents).toBe(579436);
  });

  it("budgets a quarterly bill as a monthly set-aside", () => {
    expect(monthlyCents(TRASH)).toBe(2200);
    expect(planFor(context(), TRASH, "2026-12").plannedCents).toBe(2200);
  });

  it("counts a card's payments this month and adds up the month", () => {
    const plan = planFor(context(), CHASE, "2026-11");
    expect(plan.status).toBe("accruing");
    expect(plan.cardPaymentsCents).toBe(100000);
    // November's spending, less the refund; Health isn't in it.
    expect(plan.actualCents).toBe(130000 - 5000);
    const b = buildMonth(context(), "2026-11");
    expect(b.billsDue).toBe(4);
    expect(b.billsPaid).toBe(4);
  });

  it("counts a card payment made after last month's due date toward this month's", () => {
    expect(cardPaymentWindow({ ...CHASE, dueDay: 15 }, "2026-12")).toEqual({ start: "2026-11-16", end: "2026-12-15" });
    expect(cardPaymentWindow({ ...CHASE, dueDay: null }, "2026-12")).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    const card = { ...CHASE, dueDay: 15 };
    const pay = { category: "LOAN_PAYMENTS", categoryDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", accountId: CARD };
    const txns = [
      txn("2026-11-15", -40000, "PAYMENT THANK YOU", pay), // November's bill
      txn("2026-11-28", -60000, "PAYMENT THANK YOU", pay), // December's, paid early
    ];
    const ctx = new BudgetContext([card], txns, new Map(), "cold", "2026-12-03");
    const dec = planFor(ctx, card, "2026-12");
    expect(dec.cardPaymentsCents).toBe(60000);
    expect(dec.paidDay).toBe("2026-11-28");
    expect(planFor(ctx, card, "2026-11").cardPaymentsCents).toBe(40000);
  });

  it("uses the statement cycle when the card has a closing day", () => {
    expect(periodFor({ ...CHASE, statementCloseDay: 22 }, "2026-03")).toEqual({ start: "2026-02-23", end: "2026-03-22" });
    expect(periodFor({ ...CHASE, statementCloseDay: 31 }, "2026-02")).toEqual({ start: "2026-02-01", end: "2026-02-28" });
  });
});

describe("prediction", () => {
  it("learns the card's December lift from history", () => {
    const dec = planFor(context(), CHASE, "2026-12");
    const may = planFor(context(), CHASE, "2027-05");
    expect(dec.predictedCents).toBeGreaterThan(may.predictedCents * 1.15);
    expect(dec.confidence).toBe("high");
  });

  it("predicts a heating bill higher in January than in May", () => {
    const jan = planFor(context(), ENERGY, "2027-01");
    const may = planFor(context(), ENERGY, "2027-05");
    expect(jan.predictedCents).toBeGreaterThan(may.predictedCents * 1.6);
    expect(jan.lowCents).toBeLessThan(jan.predictedCents);
    expect(jan.highCents).toBeGreaterThan(jan.predictedCents);
  });

  it("uses the estimate, shaped by the climate, with no history", () => {
    const fresh = new BudgetContext([ENERGY], [], new Map(), "cold", TODAY);
    const jan = planFor(fresh, ENERGY, "2027-01");
    expect(jan.historyCount).toBe(0);
    expect(jan.predictedCents).toBeGreaterThan(ENERGY.amountCents);
    expect(jan.confidence).toBe("low");
  });

  it("has curves that average to one, and a region for every state", () => {
    for (const s of ["none", "electric", "gas", "electric_gas", "water", "holiday"] as const) {
      const c = seasonalCurve(s, "hot_dry");
      expect(c.reduce((a, b) => a + b, 0) / 12).toBeCloseTo(1, 6);
    }
    expect(regionFor("mn")).toBe("cold");
    expect(regionFor("AZ")).toBe("hot_dry");
    expect(regionFor(null)).toBe("mixed");
  });
});

describe("cash still to come", () => {
  it("skips what's paid, pays the card's last statement, and brings back quarterly bills", () => {
    const events = cashEvents(context(), TODAY, "2027-01-31");
    const names = (day: string) => events.filter((e) => e.day === day).map((e) => e.line.name);
    // Paid on the 1st: not again until January.
    expect(events.some((e) => e.line.id === MORTGAGE.id && e.day.startsWith("2026-12"))).toBe(false);
    expect(names("2027-01-01")).toEqual(expect.arrayContaining(["Mortgage", "Gym"]));
    // The gym is late: expected today.
    expect(names(TODAY)).toContain("Gym");
    // November's card statement on the 16th, less nothing paid yet this month.
    const chase = events.find((e) => e.line.id === CHASE.id && e.day === "2026-12-16")!;
    expect(chase.cents).toBe(130000 - 5000);
    // Pay lands on the days it did last month.
    expect(names("2026-12-15")).toContain("Salary");
    expect(names("2026-12-31")).toContain("Salary");
    // Last posted in October: next in January.
    expect(events.find((e) => e.line.id === TRASH.id)?.day).toBe("2027-01-10");
  });

  it("averages what the budget leaves over the next year", () => {
    const ctx = context();
    const savings = budgetedSavings(ctx, "2026-12");
    const b = buildMonth(ctx, "2027-06");
    expect(Math.abs(savings - (b.expectedIncomeCents - b.expectedExpensesCents))).toBeLessThan(50000);
  });
});
