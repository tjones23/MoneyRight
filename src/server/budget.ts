import type { DatabaseSync } from "node:sqlite";
import { AccountError } from "./accounts";
import { transaction } from "./db";
import { listTransactions } from "./transactions";
import { BudgetContext, regionFor, type BudgetLine, type ManualChoices } from "@/lib/budget";
import type { DateKey } from "@/lib/local-date";

/** Budget lines, the transactions placed on them by hand, and the home state; every read scoped to a user. */

function toLine(r: Record<string, unknown>): BudgetLine {
  return {
    id: r.id as number,
    name: r.name as string,
    kind: r.kind as BudgetLine["kind"],
    mode: r.mode as BudgetLine["mode"],
    amountCents: r.amount_cents as number,
    frequency: r.frequency as BudgetLine["frequency"],
    dueDay: (r.due_day as number | null) ?? null,
    autopay: r.autopay === 1,
    terms: (r.match_terms as string).split(",").filter(Boolean),
    accountId: (r.account_id as number | null) ?? null,
    statementCloseDay: (r.statement_close_day as number | null) ?? null,
    seasonal: r.seasonal as BudgetLine["seasonal"],
  };
}

export function listBudgetLines(db: DatabaseSync, userId: number): BudgetLine[] {
  return db
    .prepare("SELECT * FROM budget_lines WHERE user_id = ? ORDER BY id")
    .all(userId)
    .map((r) => toLine(r as Record<string, unknown>));
}

export function getBudgetLine(db: DatabaseSync, userId: number, lineId: number): BudgetLine | null {
  const row = db.prepare("SELECT * FROM budget_lines WHERE id = ? AND user_id = ?").get(lineId, userId);
  return row ? toLine(row as Record<string, unknown>) : null;
}

export type BudgetLineInput = Omit<BudgetLine, "id">;

function checkAccount(db: DatabaseSync, userId: number, accountId: number | null) {
  if (accountId === null) return;
  if (!db.prepare("SELECT 1 FROM accounts WHERE id = ? AND user_id = ?").get(accountId, userId)) {
    throw new AccountError("That account doesn't exist.");
  }
}

/** Adds a line, or with `lineId` replaces one of the user's; returns its id. */
export function saveBudgetLine(db: DatabaseSync, userId: number, line: BudgetLineInput, now: number, lineId?: number): number {
  checkAccount(db, userId, line.accountId);
  const values = [
    line.name,
    line.kind,
    line.mode,
    line.amountCents,
    line.frequency,
    line.dueDay,
    line.autopay ? 1 : 0,
    line.terms.join(","),
    line.accountId,
    line.statementCloseDay,
    line.seasonal,
  ];
  if (lineId === undefined) {
    const result = db
      .prepare(
        `INSERT INTO budget_lines (name, kind, mode, amount_cents, frequency, due_day, autopay, match_terms, account_id,
           statement_close_day, seasonal, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...values, userId, now);
    return Number(result.lastInsertRowid);
  }
  const result = db
    .prepare(
      `UPDATE budget_lines SET name = ?, kind = ?, mode = ?, amount_cents = ?, frequency = ?, due_day = ?, autopay = ?,
         match_terms = ?, account_id = ?, statement_close_day = ?, seasonal = ? WHERE id = ? AND user_id = ?`,
    )
    .run(...values, lineId, userId);
  if (result.changes === 0) throw new AccountError("That budget line doesn't exist.");
  return lineId;
}

/** Deletes a line; charges placed on it by hand go back to being matched automatically. */
export function deleteBudgetLine(db: DatabaseSync, userId: number, lineId: number) {
  db.prepare("DELETE FROM budget_lines WHERE id = ? AND user_id = ?").run(lineId, userId);
}

export function budgetChoices(db: DatabaseSync, userId: number): ManualChoices {
  const rows = db
    .prepare(
      `SELECT c.transaction_id, c.line_id FROM budget_choices c
       JOIN transactions t ON t.id = c.transaction_id JOIN accounts a ON a.id = t.account_id
       WHERE a.user_id = ?`,
    )
    .all(userId) as { transaction_id: number; line_id: number | null }[];
  return new Map(rows.map((r) => [r.transaction_id, r.line_id]));
}

/**
 * Places transactions by hand: on a line, left out (null), or — `undefined`
 * — back to automatic matching. Only the user's own transactions and lines.
 */
export function setBudgetChoices(db: DatabaseSync, userId: number, choices: { transactionId: number; lineId: number | null | undefined }[]) {
  transaction(db, () => {
    const ownTxn = db.prepare("SELECT 1 FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ? AND a.user_id = ?");
    const ownLine = db.prepare("SELECT 1 FROM budget_lines WHERE id = ? AND user_id = ?");
    const upsert = db.prepare(
      "INSERT INTO budget_choices (transaction_id, line_id) VALUES (?, ?) ON CONFLICT (transaction_id) DO UPDATE SET line_id = excluded.line_id",
    );
    const remove = db.prepare("DELETE FROM budget_choices WHERE transaction_id = ?");
    for (const c of choices) {
      if (!ownTxn.get(c.transactionId, userId)) throw new AccountError("That transaction doesn't exist.");
      if (c.lineId === undefined) remove.run(c.transactionId);
      else {
        if (c.lineId !== null && !ownLine.get(c.lineId, userId)) throw new AccountError("That budget line doesn't exist.");
        upsert.run(c.transactionId, c.lineId);
      }
    }
  });
}

export function homeState(db: DatabaseSync, userId: number): string | null {
  const row = db.prepare("SELECT home_state FROM budget_settings WHERE user_id = ?").get(userId) as { home_state: string | null } | undefined;
  return row?.home_state ?? null;
}

export function saveHomeState(db: DatabaseSync, userId: number, state: string | null) {
  db.prepare(
    "INSERT INTO budget_settings (user_id, home_state) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET home_state = excluded.home_state",
  ).run(userId, state);
}

/** Everything the budget works from, for one user, as of `today`. */
export function budgetContext(db: DatabaseSync, userId: number, today: DateKey): BudgetContext {
  return new BudgetContext(
    listBudgetLines(db, userId),
    listTransactions(db, userId),
    budgetChoices(db, userId),
    regionFor(homeState(db, userId)),
    today,
  );
}
