import { isTransfer, type Txn } from "./cash-flow";
import { addDays, daysBetween, nthMonthDay, type DateKey } from "./local-date";
import { formatCents } from "./money";

/**
 * A by-hand monthly budget checked against transactions, in three parts:
 *
 * 1. Matching: which line each transaction counts toward. A choice made by
 *    hand wins; then a line's keywords (the longest match, so "Gas &
 *    Electric" beats "Gas"); then a credit card line's "everything else",
 *    every charge on that card no other line claimed. So a health premium
 *    charged to the card counts as Health, not toward the card's budget.
 * 2. Paid: what posted this month against what the line expects.
 * 3. Prediction, for lines that vary (utilities, a card's statement): the
 *    line's past periods with seasonality taken out, weighted toward recent
 *    ones, then the target month's seasonality put back — a curve for the
 *    home state's climate at first, learned from the person's own history
 *    once there's a year of it.
 *
 * Amounts are integer cents; transactions keep Plaid's sign (positive is
 * money out). Pure: takes today rather than reading the clock.
 */

export type LineKind = "income" | "expense";
/** Fixed: the same each time. Variable: predicted from history. Card: everything on a card no other line claims. */
export type LineMode = "fixed" | "variable" | "card";
export type Frequency = "monthly" | "quarterly" | "yearly";
export type Seasonal = "none" | "electric" | "gas" | "electric_gas" | "water" | "holiday";
export type Region = "cold" | "mixed" | "hot_humid" | "hot_dry" | "marine";

export interface BudgetLine {
  id: number;
  name: string;
  kind: LineKind;
  mode: LineMode;
  /** Per charge: a quarterly bill's quarterly amount. For a variable line or card, the estimate. */
  amountCents: number;
  frequency: Frequency;
  /** Day of the month it's due or paid, 1–31; null if it has none. */
  dueDay: number | null;
  autopay: boolean;
  /** Words that pick its transactions out, matched against name and merchant, any case. */
  terms: string[];
  /** A card line's card; on any other line, only charges on this account count. */
  accountId: number | null;
  /** A card's statement closing day: its period runs from the day after one to the next. Null: calendar months. */
  statementCloseDay: number | null;
  seasonal: Seasonal;
}

export interface BudgetTxn extends Txn {
  id: number;
}

/** A transaction chosen by hand: counted toward a line, or (null) left out of the budget. */
export type ManualChoices = Map<number, number | null>;

export const FREQUENCY_LABEL: Record<Frequency, string> = { monthly: "Monthly", quarterly: "Quarterly", yearly: "Yearly" };
const PER_MONTH: Record<Frequency, number> = { monthly: 1, quarterly: 3, yearly: 12 };

export const SEASONAL_LABEL: Record<Seasonal, string> = {
  none: "Doesn't change with the seasons",
  electric: "Electric (peaks with air conditioning)",
  gas: "Gas or heating oil (peaks in winter)",
  electric_gas: "Electric and gas together",
  water: "Water (peaks in summer)",
  holiday: "Card spending (holiday lift)",
};

export const REGION_LABEL: Record<Region, string> = {
  cold: "cold",
  mixed: "mixed",
  hot_humid: "hot and humid",
  hot_dry: "hot and dry",
  marine: "mild coastal",
};

export function monthlyCents(line: Pick<BudgetLine, "amountCents" | "frequency">): number {
  return Math.round(line.amountCents / PER_MONTH[line.frequency]);
}

/** "a, b , ,c" → ["a", "b", "c"]. */
export function parseTerms(text: string): string[] {
  return [...new Set(text.split(",").map((t) => t.trim()).filter(Boolean))].slice(0, 20);
}

// ---------------------------------------------------------------------------
// Seasonality
// ---------------------------------------------------------------------------

//                     Jan   Feb   Mar   Apr   May   Jun   Jul   Aug   Sep   Oct   Nov   Dec
const HEAT: Record<Region, number[]> = {
  cold: /*       */ [2.0, 1.8, 1.5, 1.0, 0.6, 0.4, 0.35, 0.35, 0.45, 0.8, 1.3, 1.8],
  mixed: /*      */ [1.8, 1.6, 1.3, 0.9, 0.6, 0.45, 0.4, 0.4, 0.5, 0.8, 1.2, 1.6],
  hot_humid: /*  */ [1.5, 1.3, 1.0, 0.8, 0.7, 0.7, 0.7, 0.7, 0.7, 0.8, 1.0, 1.4],
  hot_dry: /*    */ [1.7, 1.5, 1.1, 0.8, 0.6, 0.5, 0.5, 0.5, 0.55, 0.8, 1.2, 1.6],
  marine: /*     */ [1.6, 1.4, 1.3, 1.0, 0.75, 0.55, 0.45, 0.45, 0.55, 0.85, 1.2, 1.5],
};
const COOL: Record<Region, number[]> = {
  cold: /*       */ [1.05, 0.95, 0.9, 0.85, 0.9, 1.1, 1.3, 1.3, 1.0, 0.85, 0.9, 1.0],
  mixed: /*      */ [1.0, 0.95, 0.85, 0.8, 0.95, 1.2, 1.4, 1.4, 1.15, 0.85, 0.85, 1.0],
  hot_humid: /*  */ [0.85, 0.8, 0.8, 0.9, 1.1, 1.3, 1.45, 1.45, 1.25, 1.0, 0.8, 0.85],
  hot_dry: /*    */ [0.7, 0.7, 0.75, 0.85, 1.1, 1.45, 1.6, 1.55, 1.35, 0.95, 0.75, 0.7],
  marine: /*     */ [1.25, 1.15, 1.05, 0.95, 0.85, 0.8, 0.85, 0.85, 0.85, 0.95, 1.1, 1.25],
};
const WATER: Record<"default" | "hot_dry" | "marine", number[]> = {
  default: /*    */ [0.85, 0.85, 0.9, 0.95, 1.05, 1.2, 1.3, 1.25, 1.1, 0.95, 0.85, 0.85],
  hot_dry: /*    */ [0.75, 0.75, 0.85, 1.0, 1.15, 1.3, 1.35, 1.3, 1.15, 1.0, 0.85, 0.75],
  marine: /*     */ [0.8, 0.8, 0.85, 0.9, 1.05, 1.25, 1.4, 1.4, 1.15, 0.9, 0.8, 0.8],
};
/** Gift season on a card; deliberately mild. */
const HOLIDAY = [0.92, 0.94, 0.98, 0.99, 1.0, 1.0, 1.0, 1.0, 0.98, 1.0, 1.06, 1.2];

/** Twelve multipliers, January first, averaging 1 — so an estimate reads as an average month. */
export function seasonalCurve(seasonal: Seasonal, region: Region): number[] {
  const raw =
    seasonal === "gas"
      ? HEAT[region]
      : seasonal === "electric"
        ? COOL[region]
        : seasonal === "electric_gas"
          ? HEAT[region].map((h, i) => (h + COOL[region][i]) / 2)
          : seasonal === "water"
            ? WATER[region === "hot_dry" || region === "marine" ? region : "default"]
            : seasonal === "holiday"
              ? HOLIDAY
              : Array<number>(12).fill(1);
  const mean = raw.reduce((a, b) => a + b, 0) / 12;
  return raw.map((v) => v / mean);
}

/** States and DC with a climate region: coarse, but enough for the curve's shape; history refines it. */
export const STATES: { code: string; name: string; region: Region }[] = [
  ["AL", "Alabama", "hot_humid"], ["AK", "Alaska", "cold"], ["AZ", "Arizona", "hot_dry"], ["AR", "Arkansas", "hot_humid"],
  ["CA", "California", "marine"], ["CO", "Colorado", "cold"], ["CT", "Connecticut", "cold"], ["DE", "Delaware", "mixed"],
  ["DC", "District of Columbia", "mixed"], ["FL", "Florida", "hot_humid"], ["GA", "Georgia", "hot_humid"], ["HI", "Hawaii", "hot_humid"],
  ["ID", "Idaho", "cold"], ["IL", "Illinois", "cold"], ["IN", "Indiana", "cold"], ["IA", "Iowa", "cold"],
  ["KS", "Kansas", "mixed"], ["KY", "Kentucky", "mixed"], ["LA", "Louisiana", "hot_humid"], ["ME", "Maine", "cold"],
  ["MD", "Maryland", "mixed"], ["MA", "Massachusetts", "cold"], ["MI", "Michigan", "cold"], ["MN", "Minnesota", "cold"],
  ["MS", "Mississippi", "hot_humid"], ["MO", "Missouri", "mixed"], ["MT", "Montana", "cold"], ["NE", "Nebraska", "cold"],
  ["NV", "Nevada", "hot_dry"], ["NH", "New Hampshire", "cold"], ["NJ", "New Jersey", "mixed"], ["NM", "New Mexico", "hot_dry"],
  ["NY", "New York", "cold"], ["NC", "North Carolina", "mixed"], ["ND", "North Dakota", "cold"], ["OH", "Ohio", "cold"],
  ["OK", "Oklahoma", "mixed"], ["OR", "Oregon", "marine"], ["PA", "Pennsylvania", "cold"], ["RI", "Rhode Island", "cold"],
  ["SC", "South Carolina", "hot_humid"], ["SD", "South Dakota", "cold"], ["TN", "Tennessee", "mixed"], ["TX", "Texas", "hot_humid"],
  ["UT", "Utah", "cold"], ["VT", "Vermont", "cold"], ["VA", "Virginia", "mixed"], ["WA", "Washington", "marine"],
  ["WV", "West Virginia", "mixed"], ["WI", "Wisconsin", "cold"], ["WY", "Wyoming", "cold"],
].map(([code, name, region]) => ({ code, name, region: region as Region }));

/** A state's climate; mixed when unset or unknown. */
export function regionFor(state: string | null | undefined): Region {
  return STATES.find((s) => s.code === state?.toUpperCase())?.region ?? "mixed";
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** A payment to a credit card, or any other move between your own accounts. */
const isMove = isTransfer;

/** Income lines take money in; expense lines charges, and refunds that reduce them — never income or a transfer in. */
function signFits(line: BudgetLine, t: Txn): boolean {
  if (line.kind === "income") return t.amountCents < 0;
  return t.amountCents > 0 || (!isMove(t) && t.category !== "INCOME");
}

/** What a card's own budget takes: purchases and refunds, never a payment to it. */
function cardSpending(t: Txn): boolean {
  return !isMove(t) && t.category !== "INCOME";
}

/** Transaction id → line id, for every transaction that counts toward a line. */
export function assign(lines: BudgetLine[], txns: BudgetTxn[], manual: ManualChoices): Map<number, number> {
  const ids = new Set(lines.map((l) => l.id));
  const keyword = lines.filter((l) => l.mode !== "card" && l.terms.length > 0);
  const cards = lines.filter((l) => l.mode === "card" && l.accountId !== null);
  const result = new Map<number, number>();
  for (const t of txns) {
    if (manual.has(t.id)) {
      const chosen = manual.get(t.id)!;
      if (chosen === null) continue;
      if (ids.has(chosen)) {
        result.set(t.id, chosen);
        continue;
      }
      // A line since deleted: matched as if never chosen.
    }
    const text = `${t.name} ${t.merchant ?? ""}`.toLowerCase();
    let best: BudgetLine | null = null;
    let bestLength = 0;
    for (const line of keyword) {
      if ((line.accountId !== null && line.accountId !== t.accountId) || !signFits(line, t)) continue;
      for (const term of line.terms) {
        if (term.length > bestLength && text.includes(term.toLowerCase())) {
          best = line;
          bestLength = term.length;
        }
      }
    }
    if (best) {
      result.set(t.id, best.id);
      continue;
    }
    const card = cards.find((c) => c.accountId === t.accountId);
    if (card && cardSpending(t)) result.set(t.id, card.id);
  }
  return result;
}

/** What a transaction adds to its line: income flips Plaid's sign. */
export function lineCents(line: Pick<BudgetLine, "kind">, t: Txn): number {
  return line.kind === "income" ? -t.amountCents : t.amountCents;
}

// ---------------------------------------------------------------------------
// Months and periods
// ---------------------------------------------------------------------------

/** "YYYY-MM". */
export type MonthKey = string;

export function monthOf(day: DateKey): MonthKey {
  return day.slice(0, 7);
}

export function addMonths(month: MonthKey, k: number): MonthKey {
  return nthMonthDay(`${month}-01`, k, 1).slice(0, 7);
}

/** Day `day` of `month`, clamped to its length. */
export function dayIn(month: MonthKey, day: number): DateKey {
  return nthMonthDay(`${month}-01`, 0, Math.max(1, day));
}

export function monthEnd(month: MonthKey): DateKey {
  return addDays(`${addMonths(month, 1)}-01`, -1);
}

export interface Period {
  start: DateKey;
  /** Inclusive. */
  end: DateKey;
}

/** A line's period for `month`: the calendar month, or for a card with a closing day, the statement that closes in it. */
export function periodFor(line: BudgetLine, month: MonthKey): Period {
  if (line.mode === "card" && line.statementCloseDay) {
    return { start: addDays(dayIn(addMonths(month, -1), line.statementCloseDay), 1), end: dayIn(month, line.statementCloseDay) };
  }
  return { start: `${month}-01`, end: monthEnd(month) };
}

/**
 * The days a card's payments count toward `month`'s due date: from the day after
 * last month's due date through this month's, so paying on Nov 28 counts for a
 * bill due Dec 15. With no due day, the calendar month.
 */
export function cardPaymentWindow(line: BudgetLine, month: MonthKey): Period {
  if (line.dueDay) return { start: addDays(dayIn(addMonths(month, -1), line.dueDay), 1), end: dayIn(month, line.dueDay) };
  return { start: `${month}-01`, end: monthEnd(month) };
}

// ---------------------------------------------------------------------------
// The month
// ---------------------------------------------------------------------------

export type LineStatus =
  | "paid"
  | "partial"
  | "upcoming"
  | "due_soon"
  | "overdue"
  | "not_due"
  | "accruing"
  | "received"
  | "expected"
  | "missed"
  | "future"
  | "untracked";

export interface HistoryPoint extends Period {
  cents: number;
}

export interface LinePlan {
  line: BudgetLine;
  period: Period;
  /** The by-hand amount for a month. */
  plannedCents: number;
  /** What the month should come to, before anything posts. */
  predictedCents: number;
  lowCents: number;
  highCents: number;
  /** What has posted toward it in the period. */
  actualCents: number;
  /** Best guess for the whole period: posted, or predicted, or (a card mid-statement) posted plus the rest of the period's share. */
  expectedCents: number;
  /** This month's seasonal multiplier. */
  factor: number;
  /** Past periods the prediction drew on. */
  historyCount: number;
  confidence: "fixed" | "low" | "medium" | "high";
  explanation: string;
  /** Whole past periods, oldest first. */
  history: HistoryPoint[];
  /** This period's, newest first. */
  txns: BudgetTxn[];
  isFuture: boolean;
  isComplete: boolean;
  status: LineStatus;
  /** When it was paid or received; for a card, its latest payment toward this month's due date. */
  paidDay: DateKey | null;
  /** A card: payments to it since last month's due date (see cardPaymentWindow). */
  cardPaymentsCents: number;
  /** This month's due date, if it has a due day. */
  dueDay: DateKey | null;
}

export interface BudgetMonth {
  month: MonthKey;
  income: LinePlan[];
  expenses: LinePlan[];
  plannedIncomeCents: number;
  expectedIncomeCents: number;
  receivedCents: number;
  plannedExpensesCents: number;
  expectedExpensesCents: number;
  spentCents: number;
  /** Monthly bills, not cards or set-asides. */
  billsDue: number;
  billsPaid: number;
}

/** How many past periods a prediction looks back over. */
const MAX_HISTORY = 24;
/** A fixed bill is paid once this share of it has posted, allowing for a small change in the charge. */
const PAID_SHARE = 0.9;

/** Lookups shared by every line in one pass. */
export class BudgetContext {
  readonly byLine = new Map<number, BudgetTxn[]>();
  /** Transaction id → the line it counts toward. */
  readonly assignment: Map<number, number>;
  readonly earliest: DateKey;
  readonly manualLines: Set<number>;

  constructor(
    readonly lines: BudgetLine[],
    readonly txns: BudgetTxn[],
    readonly manual: ManualChoices,
    readonly region: Region,
    readonly today: DateKey,
  ) {
    const assignment = assign(lines, txns, manual);
    for (const t of txns) {
      const lineId = assignment.get(t.id);
      if (lineId !== undefined) this.byLine.set(lineId, [...(this.byLine.get(lineId) ?? []), t]);
    }
    for (const list of this.byLine.values()) list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    this.earliest = txns.reduce((min, t) => (t.day < min ? t.day : min), today);
    this.manualLines = new Set([...manual.values()].filter((v): v is number => v !== null));
    this.assignment = assignment;
  }

  /** The line's transactions within [start, end]. */
  within(line: BudgetLine, { start, end }: Period): BudgetTxn[] {
    return (this.byLine.get(line.id) ?? []).filter((t) => t.day >= start && t.day <= end);
  }

  /** Payments made to a card toward `month`'s due date: since last month's due date. */
  cardPayments(line: BudgetLine, month: MonthKey): BudgetTxn[] {
    const { start, end } = cardPaymentWindow(line, month);
    return this.txns.filter(
      (t) => t.accountId === line.accountId && t.amountCents < 0 && isMove(t) && t.day >= start && t.day <= end,
    );
  }
}

export function buildMonth(ctx: BudgetContext, month: MonthKey): BudgetMonth {
  const plans = ctx.lines.map((l) => planFor(ctx, l, month));
  const order = (list: LinePlan[]) =>
    list.sort(
      (a, b) =>
        (a.line.dueDay ?? 99) - (b.line.dueDay ?? 99) ||
        PER_MONTH[a.line.frequency] - PER_MONTH[b.line.frequency] ||
        a.line.name.localeCompare(b.line.name),
    );
  const income = order(plans.filter((p) => p.line.kind === "income"));
  const expenses = order(plans.filter((p) => p.line.kind === "expense"));
  const sum = (list: LinePlan[], f: (p: LinePlan) => number) => list.reduce((n, p) => n + f(p), 0);
  const bills = expenses.filter((p) => p.line.mode !== "card" && p.line.frequency === "monthly");
  return {
    month,
    income,
    expenses,
    plannedIncomeCents: sum(income, (p) => p.plannedCents),
    expectedIncomeCents: sum(income, (p) => p.expectedCents),
    receivedCents: sum(income, (p) => p.actualCents),
    plannedExpensesCents: sum(expenses, (p) => p.plannedCents),
    expectedExpensesCents: sum(expenses, (p) => p.expectedCents),
    spentCents: sum(expenses, (p) => p.actualCents),
    billsDue: bills.length,
    billsPaid: bills.filter((p) => p.status === "paid").length,
  };
}

export function planFor(ctx: BudgetContext, line: BudgetLine, month: MonthKey): LinePlan {
  const period = periodFor(line, month);
  const txns = ctx.within(line, period);
  const actual = txns.reduce((n, t) => n + lineCents(line, t), 0);
  const isFuture = period.start > ctx.today;
  const isComplete = period.end < ctx.today;
  const planned = monthlyCents(line);

  const history: HistoryPoint[] = [];
  for (let i = 1; i <= MAX_HISTORY; i++) {
    const p = periodFor(line, addMonths(month, -i));
    if (p.start < ctx.earliest) break;
    if (p.end >= ctx.today) continue;
    history.unshift({ ...p, cents: ctx.within(line, p).reduce((n, t) => n + lineCents(line, t), 0) });
  }

  let prediction: Prediction;
  if (line.mode === "fixed" || line.frequency !== "monthly") {
    prediction = {
      cents: planned,
      low: planned,
      high: planned,
      factor: 1,
      count: history.filter((h) => h.cents !== 0).length,
      confidence: "fixed",
      explanation:
        line.frequency === "monthly"
          ? `Fixed at ${formatCents(line.amountCents)} a month.`
          : `${formatCents(line.amountCents)} billed ${FREQUENCY_LABEL[line.frequency].toLowerCase()}, set aside as ${formatCents(planned)} a month.`,
    };
  } else {
    prediction = predict(line, history, month, ctx.region);
  }

  let expected: number;
  if (line.frequency !== "monthly") expected = planned;
  else if (line.mode === "card") {
    if (isFuture) expected = prediction.cents;
    else if (isComplete) expected = actual !== 0 || history.length > 0 ? actual : prediction.cents;
    else {
      // Spending accrues until the statement closes: what's posted, plus the predicted share of what's left of it.
      const total = daysBetween(period.start, period.end) + 1;
      const elapsed = Math.min(total, Math.max(0, daysBetween(period.start, ctx.today) + 1));
      expected = actual + Math.max(0, Math.round((prediction.cents * (total - elapsed)) / total));
    }
  } else if (line.mode === "fixed") {
    // Twice-monthly pay half in still expects the other half; a bill charged a little under its amount is paid.
    expected = actual >= planned * PAID_SHARE ? actual : Math.max(actual, planned);
  } else expected = actual > 0 ? actual : prediction.cents;

  const dueDay = line.dueDay ? dayIn(month, line.dueDay) : null;
  const { status, paidDay, cardPayments } = statusFor(ctx, line, month, txns, actual, isFuture, isComplete, dueDay);
  return {
    line,
    period,
    plannedCents: planned,
    predictedCents: Math.round(prediction.cents),
    lowCents: Math.round(prediction.low),
    highCents: Math.round(prediction.high),
    actualCents: actual,
    expectedCents: Math.round(expected),
    factor: prediction.factor,
    historyCount: prediction.count,
    confidence: prediction.confidence,
    explanation: prediction.explanation,
    history,
    txns: [...txns].reverse(),
    isFuture,
    isComplete,
    status,
    paidDay,
    cardPaymentsCents: cardPayments,
    dueDay,
  };
}

function statusFor(
  ctx: BudgetContext,
  line: BudgetLine,
  month: MonthKey,
  txns: BudgetTxn[],
  actual: number,
  isFuture: boolean,
  isComplete: boolean,
  due: DateKey | null,
): { status: LineStatus; paidDay: DateKey | null; cardPayments: number } {
  const none = { paidDay: null, cardPayments: 0 };
  if (isFuture) return { status: "future", ...none };
  const last = txns.at(-1)?.day ?? null;

  if (line.mode === "card") {
    const payments = ctx.cardPayments(line, month);
    return {
      status: "accruing",
      paidDay: payments.reduce<DateKey | null>((max, t) => (max === null || t.day > max ? t.day : max), null),
      cardPayments: payments.reduce((n, t) => n - t.amountCents, 0),
    };
  }
  const tracked = line.terms.length > 0 || ctx.manualLines.has(line.id);
  if (line.kind === "income") {
    if (actual > 0) return { status: "received", paidDay: last, cardPayments: 0 };
    if (!tracked) return { status: "untracked", ...none };
    return { status: isComplete ? "missed" : "expected", ...none };
  }
  if (line.frequency !== "monthly") return actual > 0 ? { status: "paid", paidDay: last, cardPayments: 0 } : { status: "not_due", ...none };
  if (actual > 0) {
    const full = line.mode === "variable" || actual >= line.amountCents * PAID_SHARE;
    return { status: full ? "paid" : "partial", paidDay: last, cardPayments: 0 };
  }
  // Nothing could ever match it: say so rather than call it overdue.
  if (!tracked) return { status: "untracked", ...none };
  if (isComplete) return { status: "overdue", ...none };
  if (due) {
    const days = daysBetween(ctx.today, due);
    // A day's grace for an ACH to post.
    if (days < -1) return { status: "overdue", ...none };
    if (days <= 3) return { status: "due_soon", ...none };
  }
  return { status: "upcoming", ...none };
}

// ---------------------------------------------------------------------------
// Prediction
// ---------------------------------------------------------------------------

interface Prediction {
  cents: number;
  low: number;
  high: number;
  factor: number;
  count: number;
  confidence: LinePlan["confidence"];
  explanation: string;
}

const monthName = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });

/** Month of the year (0–11) a period stands for: the month it ends in — a card's closing month. */
function monthIndex(p: Period): number {
  return Number(p.end.slice(5, 7)) - 1;
}

export function predict(line: BudgetLine, history: HistoryPoint[], month: MonthKey, region: Region): Prediction {
  const prior = seasonalCurve(line.seasonal, region);
  // An empty month is almost always a bill that posted early or late into the next one, not a free month.
  const points = history.filter((h) => h.cents > 0);
  const n = points.length;

  // The climate's curve, giving way to the person's own pattern once there's a year of it.
  let season = prior;
  const learned = n >= 12;
  if (learned) {
    const mean = points.reduce((s, p) => s + p.cents, 0) / n;
    const byMonth = new Map<number, number[]>();
    for (const p of points) byMonth.set(monthIndex(p), [...(byMonth.get(monthIndex(p)) ?? []), p.cents / mean]);
    const w = n >= 24 ? 0.7 : 0.5;
    season = prior.map((v, m) => {
      const own = byMonth.get(m);
      return own ? (1 - w) * v + (w * own.reduce((a, b) => a + b, 0)) / own.length : v;
    });
    const norm = season.reduce((a, b) => a + b, 0) / 12;
    season = season.map((v) => v / norm);
  }

  const factor = season[Number(month.slice(5, 7)) - 1];
  const name = monthName.format(new Date(`${month}-15T12:00:00Z`));
  const seasonNote =
    Math.abs(factor - 1) < 0.03
      ? `${name} is a typical month`
      : `${name} usually runs ${Math.round(Math.abs(factor - 1) * 100)}% ${factor > 1 ? "above" : "below"} average`;
  const climate = line.seasonal !== "none" ? `a ${REGION_LABEL[region]} climate` : null;
  const source = learned ? ` (learned from your history${climate ? ` and ${climate}` : ""})` : climate ? ` for ${climate}` : "";

  if (n === 0) {
    const guess = line.amountCents * factor;
    return {
      cents: guess,
      low: guess * 0.8,
      high: guess * 1.2,
      factor,
      count: 0,
      confidence: "low",
      explanation: `No history yet, so this is your ${formatCents(line.amountCents)} estimate. ${seasonNote}${source}.`,
    };
  }

  // Seasonality out, then a recency-weighted average of the last six.
  const flat = points.map((p) => p.cents / season[monthIndex(p)]);
  const recent = flat.slice(-6);
  let level = recent.reduce((s, v, i) => s + v * (i + 1), 0) / recent.reduce((s, _, i) => s + i + 1, 0);
  // With little history, lean on the estimate too.
  if (n < 3 && line.amountCents > 0) level = (level * n + line.amountCents * (3 - n)) / 3;
  const cents = level * factor;

  const window = flat.slice(-12);
  let sd: number;
  if (window.length >= 3) {
    const avg = window.reduce((a, b) => a + b, 0) / window.length;
    sd = Math.sqrt(window.reduce((s, v) => s + (v - avg) ** 2, 0) / (window.length - 1));
  } else sd = level * 0.15;
  const spread = Math.max(sd * factor, cents * 0.05);

  return {
    cents,
    low: Math.max(0, cents - spread),
    high: cents + spread,
    factor,
    count: n,
    confidence: n >= 12 ? "high" : n >= 4 ? "medium" : "low",
    explanation: `From ${n} past ${n === 1 ? "period" : "periods"}: a typical one runs about ${formatCents(Math.round(level), { whole: true })} with seasonality taken out, weighted toward recent months. ${seasonNote}${source}.`,
  };
}

// ---------------------------------------------------------------------------
// Cash still to come
// ---------------------------------------------------------------------------

export interface CashEvent {
  line: BudgetLine;
  day: DateKey;
  cents: number;
  income: boolean;
  /** "predicted", "rest of it", "last statement"… */
  note: string;
}

/**
 * The budget as dated cash, from `from` (today) to `to`: what's still to
 * arrive or be paid. Paid bills and received income drop out; what's left
 * of one lands on its due day (or the days it posted last month, so
 * twice-monthly pay lands twice), or today if that's passed. A card isn't
 * cash until it's paid, so it's one payment a month for the previous
 * statement, less payments already made. A quarterly or yearly bill comes
 * one period after it last posted.
 */
export function cashEvents(ctx: BudgetContext, from: DateKey, to: DateKey): CashEvent[] {
  const events: CashEvent[] = [];
  for (let m = monthOf(from); `${m}-01` <= to; m = addMonths(m, 1)) {
    for (const line of ctx.lines.filter((l) => l.frequency === "monthly")) {
      if (line.mode === "card") cardPayment(ctx, events, line, m);
      else scheduled(ctx, events, line, m);
    }
  }
  for (const line of ctx.lines.filter((l) => l.frequency !== "monthly")) nonMonthly(ctx, events, line, from, to);
  return events
    .filter((e) => e.day >= from && e.day <= to && e.cents > 0)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : Number(b.income) - Number(a.income)));
}

function scheduled(ctx: BudgetContext, events: CashEvent[], line: BudgetLine, month: MonthKey) {
  const plan = planFor(ctx, line, month);
  if (plan.isComplete || plan.status === "paid" || (plan.status === "received" && line.mode !== "fixed")) return;
  const remaining = plan.isFuture ? plan.expectedCents : plan.expectedCents - plan.actualCents;
  if (remaining <= 0) return;
  let days = scheduleDays(ctx, line, month).map((d) => ({ day: dayIn(month, d.day), share: d.share }));
  if (!plan.isFuture) {
    // Untracked and its day gone by: no way to see whether it was paid, so don't invent a charge today.
    if (plan.status === "untracked" && days.every((d) => d.day < ctx.today)) return;
    days = days.filter((d) => d.day >= ctx.today);
    if (days.length === 0) days = [{ day: ctx.today, share: 1 }];
  }
  const total = days.reduce((n, d) => n + d.share, 0);
  const note = line.mode === "variable" && plan.actualCents === 0 ? "predicted" : plan.actualCents > 0 ? "the rest of it" : "";
  for (const d of days) {
    events.push({ line, day: d.day, cents: Math.round((remaining * d.share) / total), income: line.kind === "income", note });
  }
}

function cardPayment(ctx: BudgetContext, events: CashEvent[], line: BudgetLine, month: MonthKey) {
  // This month's payment is for last month's statement.
  const prev = planFor(ctx, line, addMonths(month, -1));
  const statement = prev.isComplete && (prev.actualCents !== 0 || prev.history.length > 0) ? prev.actualCents : prev.expectedCents;
  const paid = ctx.cardPayments(line, month).reduce((n, t) => n - t.amountCents, 0);
  const remaining = statement - paid;
  if (remaining < Math.max(100, statement * 0.02)) return;
  let day = line.dueDay;
  if (!day) {
    const last = ctx.txns
      .filter((t) => t.accountId === line.accountId && t.amountCents < 0 && isMove(t) && t.day < `${month}-01`)
      .reduce<DateKey | null>((max, t) => (max === null || t.day > max ? t.day : max), null);
    day = last ? Number(last.slice(8, 10)) : 25;
  }
  const date = dayIn(month, day);
  events.push({
    line,
    day: date < ctx.today ? ctx.today : date,
    cents: Math.round(remaining),
    income: false,
    note: prev.isComplete ? "last statement" : "statement, predicted",
  });
}

function nonMonthly(ctx: BudgetContext, events: CashEvent[], line: BudgetLine, from: DateKey, to: DateKey) {
  const posted = ctx.byLine.get(line.id) ?? [];
  if (line.kind === "income" || line.amountCents <= 0 || posted.length === 0) return;
  const step = PER_MONTH[line.frequency];
  const last = posted.at(-1)!.day;
  const day = Number(last.slice(8, 10));
  for (let k = step; ; k += step) {
    const next = nthMonthDay(last, k, day);
    if (next > to) break;
    if (next >= from) events.push({ line, day: next, cents: line.amountCents, income: false, note: `billed ${FREQUENCY_LABEL[line.frequency].toLowerCase()}` });
  }
}

/** The days a line lands on, with each one's share: its due day, or the days it posted in the latest month with any. */
function scheduleDays(ctx: BudgetContext, line: BudgetLine, month: MonthKey): { day: number; share: number }[] {
  if (line.dueDay) return [{ day: line.dueDay, share: 1 }];
  for (let back = 1; back <= 3; back++) {
    const m = addMonths(month, -back);
    const txns = ctx.within(line, { start: `${m}-01`, end: monthEnd(m) });
    const total = txns.reduce((n, t) => n + Math.abs(t.amountCents), 0);
    if (total === 0) continue;
    const byDay = new Map<number, number>();
    const last = Number(monthEnd(m).slice(8, 10));
    for (const t of txns) {
      // Month-end stays month-end in a shorter month.
      const d = Number(t.day.slice(8, 10));
      byDay.set(d >= last ? 31 : d, (byDay.get(d >= last ? 31 : d) ?? 0) + Math.abs(t.amountCents));
    }
    return [...byDay].map(([day, cents]) => ({ day, share: cents / total }));
  }
  return [{ day: 1, share: 1 }];
}

/**
 * What the budget leaves each month on average over the next twelve —
 * expected income less expected spending, seasons included — for the
 * net-worth forecast's monthly savings.
 */
export function budgetedSavings(ctx: BudgetContext, from: MonthKey, months = 12): number {
  let total = 0;
  for (let k = 1; k <= months; k++) {
    const b = buildMonth(ctx, addMonths(from, k));
    total += b.expectedIncomeCents - b.expectedExpensesCents;
  }
  return Math.round(total / months);
}
