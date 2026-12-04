"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { appContext } from "@/server/context";
import { AccountError } from "@/server/accounts";
import { requireUser } from "@/server/auth";
import {
  budgetChoices,
  budgetContext,
  deleteBudgetLine,
  getBudgetLine,
  saveBudgetLine,
  saveHomeState,
  setBudgetChoices,
  type BudgetLineInput,
} from "@/server/budget";
import { parseTerms, SEASONAL_LABEL, STATES, type Frequency, type LineKind, type LineMode, type Seasonal } from "@/lib/budget";
import { todayKey } from "@/lib/local-date";
import { parseDecimalToCents } from "@/lib/money";

/** Budget lines, charges placed by hand, and the home state. */

export interface BudgetFormState {
  error?: string;
  done?: string;
}

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function attempt(fn: () => string): BudgetFormState {
  try {
    const done = fn();
    refresh();
    return { done };
  } catch (error) {
    if (error instanceof AccountError) return { error: error.message };
    throw error;
  }
}

function dayOfMonth(text: string, what: string): number | null {
  if (!text) return null;
  const day = Number(text);
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new AccountError(`${what} should be a day of the month, 1 to 31.`);
  return day;
}

/** A line from the add/edit form. */
function parseLine(form: FormData): BudgetLineInput {
  const name = field(form, "name").slice(0, 60);
  const kind = field(form, "kind") as LineKind;
  const mode = field(form, "mode") as LineMode;
  const frequency = (field(form, "frequency") || "monthly") as Frequency;
  const seasonal = (field(form, "seasonal") || "none") as Seasonal;
  const amount = parseDecimalToCents(field(form, "amount"));
  const account = field(form, "accountId");
  if (!name) throw new AccountError("Give the line a name, e.g. “Mortgage”.");
  if (kind !== "income" && kind !== "expense") throw new AccountError("Pick income or spending.");
  if (mode !== "fixed" && mode !== "variable" && mode !== "card") throw new AccountError("Pick how the amount works.");
  if (!["monthly", "quarterly", "yearly"].includes(frequency)) throw new AccountError("Pick how often it's charged.");
  if (!(seasonal in SEASONAL_LABEL)) throw new AccountError("Pick a seasonal pattern.");
  if (amount === null || amount < 0) throw new AccountError("Enter the amount, e.g. 110 or 3,713.99.");
  if (mode === "card" && !account) throw new AccountError("Pick the card this line covers.");
  if (mode === "card" && kind === "income") throw new AccountError("A card line is spending.");
  const card = mode === "card";
  return {
    name,
    kind,
    mode,
    amountCents: amount,
    frequency: card ? "monthly" : frequency,
    dueDay: dayOfMonth(field(form, "dueDay"), card ? "The payment day" : "The due day"),
    autopay: form.get("autopay") === "on",
    terms: card ? [] : parseTerms(field(form, "terms")),
    accountId: account ? Number(account) : null,
    statementCloseDay: card ? dayOfMonth(field(form, "statementCloseDay"), "The closing day") : null,
    seasonal: kind === "income" ? "none" : seasonal,
  };
}

export async function saveBudgetLineAction(_prev: BudgetFormState, form: FormData): Promise<BudgetFormState> {
  const { user } = await requireUser();
  return attempt(() => {
    const line = parseLine(form);
    const id = field(form, "lineId");
    saveBudgetLine(appContext().db, user.id, line, Date.now(), id ? Number(id) : undefined);
    return id ? "Saved." : `Added ${line.name}.`;
  });
}

/** One click from a suggestion: the same fields, hidden. */
export async function addSuggestedLineAction(form: FormData) {
  const { user } = await requireUser();
  saveBudgetLine(appContext().db, user.id, parseLine(form), Date.now());
  refresh();
}

export async function deleteBudgetLineAction(form: FormData) {
  const { user } = await requireUser();
  deleteBudgetLine(appContext().db, user.id, Number(form.get("lineId")));
  redirect("/budget");
}

/**
 * The charge picker: every transaction shown (`shown`) is either ticked
 * (`counted`) — placed on this line — or not. Unticking one that counted
 * here leaves it out of the budget; anything else unticked is left alone.
 */
export async function pickChargesAction(_prev: BudgetFormState, form: FormData): Promise<BudgetFormState> {
  const { user } = await requireUser();
  return attempt(() => {
    const { db } = appContext();
    const lineId = Number(field(form, "lineId"));
    if (!getBudgetLine(db, user.id, lineId)) throw new AccountError("That budget line doesn't exist.");
    const shown = form.getAll("shown").map(Number).filter(Number.isInteger);
    const counted = new Set(form.getAll("counted").map(Number));
    const now = budgetContext(db, user.id, todayKey()).assignment;
    const changes = shown.flatMap((transactionId): { transactionId: number; lineId: number | null }[] => {
      const here = now.get(transactionId) === lineId;
      if (counted.has(transactionId) && !here) return [{ transactionId, lineId }];
      if (!counted.has(transactionId) && here) return [{ transactionId, lineId: null }];
      return [];
    });
    setBudgetChoices(db, user.id, changes);
    return changes.length ? `Saved ${changes.length} ${changes.length === 1 ? "change" : "changes"}.` : "Nothing changed.";
  });
}

/** Back to automatic matching: one transaction, or (`lineId`) every one placed by hand on that line or left out from it. */
export async function resetChoicesAction(form: FormData) {
  const { user } = await requireUser();
  const { db } = appContext();
  const transactionId = field(form, "transactionId");
  if (transactionId) setBudgetChoices(db, user.id, [{ transactionId: Number(transactionId), lineId: undefined }]);
  else {
    const lineId = Number(field(form, "lineId"));
    const ids = (field(form, "transactionIds") || "").split(",").map(Number).filter(Number.isInteger);
    const choices = budgetChoices(db, user.id);
    const mine = [...choices].filter(([id, line]) => line === lineId || (line === null && ids.includes(id))).map(([id]) => id);
    setBudgetChoices(db, user.id, mine.map((id) => ({ transactionId: id, lineId: undefined })));
  }
  refresh();
}

export async function saveHomeStateAction(_prev: BudgetFormState, form: FormData): Promise<BudgetFormState> {
  const { user } = await requireUser();
  return attempt(() => {
    const state = field(form, "state").toUpperCase();
    if (state && !STATES.some((s) => s.code === state)) throw new AccountError("Pick a state from the list.");
    saveHomeState(appContext().db, user.id, state || null);
    return state ? "Saved — seasonal bills follow its climate." : "Saved — seasonal bills use a middle-of-the-road climate.";
  });
}
