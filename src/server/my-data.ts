import type { Ctx } from "./accounts";
import { AccountError, getUser, listUsers, logEvent, recentEvents } from "./accounts";
import { transaction } from "./db";
import { assetLoans, listAccounts, listAssets, listConnections, listScheduledLoans, snapshots } from "./finance";
import { forecastSettings, listGoals } from "./planning";
import { listTransactions } from "./transactions";
import { budgetChoices, homeState, listBudgetLines } from "./budget";
import { pruneHomeIndex } from "./home-index";
import { listPasskeys } from "./passkeys";
import { listPushDevices } from "./push";
import { revokeConnection, type Providers } from "./sync";
import { verifyPassword } from "@/lib/password";
import { todayKey } from "@/lib/local-date";

/**
 * A person's own data: all of it out, or all of it gone.
 *
 * The export carries no secrets — no password hash, authenticator secret,
 * recovery codes or bank tokens — only what the person could see in the app.
 */

export function exportUserData(ctx: Ctx, userId: number) {
  const user = getUser(ctx.db, userId);
  if (!user) throw new AccountError("No such account.");
  return {
    format: "moneyright-export-v1",
    exportedAt: new Date().toISOString(),
    account: { username: user.username, displayName: user.displayName, isAdmin: user.isAdmin },
    connections: listConnections(ctx.db, userId).map((c) => ({
      provider: c.provider,
      institution: c.institutionName,
      status: c.status,
      linkedAt: new Date(c.createdAt).toISOString(),
    })),
    accounts: listAccounts(ctx.db, userId).map((a) => ({
      id: a.id,
      name: a.name,
      institution: a.institutionName,
      kind: a.kind,
      mask: a.mask,
      source: a.source,
      countedInNetWorth: a.includeInNetWorth,
      noLongerReported: a.gone,
    })),
    balances: snapshots(ctx.db, userId, todayKey()).map((s) => ({
      accountId: s.accountId,
      day: s.day,
      balance: s.balanceCents / 100,
      // Worked back from transactions, before the account was linked.
      estimated: s.estimated,
    })),
    loanSchedules: listScheduledLoans(ctx.db, userId).map((l) => ({
      accountId: l.accountId,
      name: l.name,
      servicer: l.servicer,
      principal: l.schedule.principalCents / 100,
      unpaidInterest: l.schedule.accruedInterestCents / 100,
      ratePercent: l.schedule.annualRateBps / 100,
      monthlyPayment: l.schedule.monthlyPaymentCents / 100,
      paymentDay: l.schedule.paymentDay,
      asOf: l.schedule.anchorDate,
    })),
    assets: listAssets(ctx.db, userId).map((a) => ({
      accountId: a.accountId,
      name: a.name,
      kind: a.kind,
      value: a.valuation.valueCents / 100,
      asOf: a.valuation.asOf,
      method: a.valuation.method,
      depreciationPercentPerYear: a.valuation.method === "depreciation" ? a.valuation.annualRateBps / 100 : null,
      zip: a.valuation.zip,
      address: a.valuation.address ?? null,
    })),
    loansAgainstAssets: [...assetLoans(ctx.db, userId)].map(([assetAccountId, loanAccountIds]) => ({ assetAccountId, loanAccountIds })),
    transactions: listTransactions(ctx.db, userId, { includeUncounted: true }).map((t) => ({
      accountId: t.accountId,
      day: t.day,
      // Statement sign: money in is positive.
      amount: -t.amountCents / 100,
      name: t.name,
      merchant: t.merchant,
      category: t.category,
      categoryDetailed: t.categoryDetailed,
      pending: t.pending,
    })),
    forecastAssumptions: (({ investmentReturnBps, monthlySavingsCents, savingsSource }) => ({
      investmentReturnPercent: investmentReturnBps / 100,
      monthlySavings: monthlySavingsCents === null ? null : monthlySavingsCents / 100,
      monthlySavingsFrom: savingsSource,
    }))(forecastSettings(ctx.db, userId)),
    budget: {
      homeState: homeState(ctx.db, userId),
      lines: listBudgetLines(ctx.db, userId).map((l) => ({
        id: l.id,
        name: l.name,
        kind: l.kind,
        mode: l.mode,
        amount: l.amountCents / 100,
        frequency: l.frequency,
        dueDay: l.dueDay,
        autopay: l.autopay,
        matchWords: l.terms,
        accountId: l.accountId,
        statementCloseDay: l.statementCloseDay,
        seasonal: l.seasonal,
      })),
      // Transactions placed by hand on a line, or left out of the budget.
      chosenByHand: [...budgetChoices(ctx.db, userId)].map(([transactionId, lineId]) => {
        const t = ctx.db.prepare("SELECT day, name, amount_cents FROM transactions WHERE id = ?").get(transactionId) as
          | { day: string; name: string; amount_cents: number }
          | undefined;
        return { day: t?.day, name: t?.name, amount: t ? -t.amount_cents / 100 : null, lineId, leftOut: lineId === null };
      }),
    },
    goals: listGoals(ctx.db, userId).map((g) => ({
      name: g.name,
      accountId: g.accountId,
      target: g.targetCents / 100,
      targetDate: g.targetDate,
    })),
    passkeys: listPasskeys(ctx.db, userId).map((p) => ({ name: p.name, host: p.rpId, addedAt: new Date(p.createdAt).toISOString() })),
    signInPhones: listPushDevices(ctx.db, userId).map((d) => ({ name: d.name, addedAt: new Date(d.createdAt).toISOString() })),
    securityEvents: recentEvents(ctx.db, userId, 1000).map((e) => ({ at: new Date(e.at).toISOString(), event: e.event, detail: e.detail })),
  };
}

/** Revokes every bank link and deletes all accounts, balances and loans — the login stays. */
export async function deleteFinancialData(ctx: Ctx, providers: Providers, userId: number, now: number) {
  for (const connection of listConnections(ctx.db, userId)) await revokeConnection(ctx, providers, connection);
  transaction(ctx.db, () => {
    ctx.db.prepare("DELETE FROM connections WHERE user_id = ?").run(userId);
    // Transactions, equity links and account goals go with the accounts; net-worth goals, assumptions and the budget too.
    ctx.db.prepare("DELETE FROM accounts WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM goals WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM forecast_settings WHERE user_id = ?").run(userId);
    // Choices made by hand went with the transactions.
    ctx.db.prepare("DELETE FROM budget_lines WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM budget_settings WHERE user_id = ?").run(userId);
    pruneHomeIndex(ctx.db);
    logEvent(ctx.db, userId, "financial-data-deleted", now);
  });
}

/**
 * Whether this account may be deleted: never the last admin while other
 * people still use MoneyRight — they'd be left with no one to invite or reset.
 */
export function deletionProblem(ctx: Ctx, userId: number): string | null {
  const users = listUsers(ctx.db);
  const me = users.find((u) => u.id === userId);
  if (!me) return "No such account.";
  const otherAdmins = users.filter((u) => u.isAdmin && u.id !== userId);
  if (me.isAdmin && users.length > 1 && otherAdmins.length === 0) {
    return "You're the only admin. Remove the other people first (Settings → People).";
  }
  return null;
}

/** Deletes the person entirely: their bank links revoked, every row of theirs gone. */
export async function deleteUser(ctx: Ctx, providers: Providers, userId: number) {
  for (const connection of listConnections(ctx.db, userId)) await revokeConnection(ctx, providers, connection);
  // Everything else hangs off users with ON DELETE CASCADE.
  ctx.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  pruneHomeIndex(ctx.db);
}

export async function deleteOwnAccount(ctx: Ctx, providers: Providers, userId: number, password: string) {
  const row = ctx.db.prepare("SELECT password_hash FROM users WHERE id = ?").get(userId) as { password_hash: string } | undefined;
  if (!row || !(await verifyPassword(password, row.password_hash))) throw new AccountError("That password isn't right.");
  const problem = deletionProblem(ctx, userId);
  if (problem) throw new AccountError(problem);
  await deleteUser(ctx, providers, userId);
}

/** An admin removes someone else, typing their username to confirm. */
export async function removePerson(ctx: Ctx, providers: Providers, adminId: number, userId: number, typed: string, now: number) {
  const admin = getUser(ctx.db, adminId);
  const person = getUser(ctx.db, userId);
  if (!admin?.isAdmin) throw new AccountError("Only an admin can remove people.");
  if (!person || person.id === adminId) throw new AccountError("Remove your own account from the section below instead.");
  if (typed.trim().toLowerCase() !== person.username) throw new AccountError(`Type “${person.username}” to confirm.`);
  await deleteUser(ctx, providers, userId);
  logEvent(ctx.db, adminId, "person-removed", now, person.username);
}
