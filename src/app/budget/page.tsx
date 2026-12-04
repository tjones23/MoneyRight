import type { Metadata } from "next";
import Link from "next/link";
import { PageBody, SiteHeader } from "@/components/SiteHeader";
import { BudgetLineForm, HomeStateForm } from "@/components/BudgetForms";
import { Disclosure } from "@/components/ui/forms";
import { addSuggestedLineAction } from "@/app/actions/budget";
import { requireUser } from "@/server/auth";
import { appContext } from "@/server/context";
import { budgetContext, homeState } from "@/server/budget";
import { listAccounts } from "@/server/finance";
import { buildMonth, cashEvents, monthEnd, monthOf, type LinePlan } from "@/lib/budget";
import { merchantKey, recurringCharges, type Recurring } from "@/lib/cash-flow";
import { addDays, todayKey } from "@/lib/local-date";
import { formatCents, formatChange } from "@/lib/money";
import { formatDay, Meter, MonthNav, pickMonth, scheduleLabel, Section, StatusPill } from "./parts";

export const metadata: Metadata = { title: "Budget" };

function LineRow({ plan, month, accountName }: { plan: LinePlan; month: string; accountName: (id: number) => string | undefined }) {
  const l = plan.line;
  const card = l.mode === "card";
  const showExpected = plan.expectedCents !== plan.actualCents && !plan.isComplete;
  return (
    <li className="py-3">
      <Link href={`/budget/${l.id}?month=${month}`} className="flex items-start gap-3 hover:opacity-80">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium">{l.name}</p>
            <StatusPill plan={plan} />
          </div>
          <p className="mt-0.5 text-xs text-muted">{scheduleLabel(plan, accountName)}</p>
        </div>
        <div className="text-right">
          <p className="tabular-nums">{formatCents(plan.isFuture ? plan.expectedCents : plan.actualCents)}</p>
          <p className="text-xs text-muted tabular-nums">
            {plan.isFuture
              ? `${l.mode === "fixed" ? "planned" : "predicted"}`
              : showExpected
                ? `of ~${formatCents(plan.expectedCents, { whole: true })}`
                : `planned ${formatCents(plan.plannedCents, { whole: true })}`}
          </p>
        </div>
      </Link>
      {card && !plan.isFuture && (
        <div className="mt-2">
          <Meter share={plan.plannedCents ? plan.actualCents / plan.plannedCents : 0} />
          <p className="mt-1 text-xs text-muted">
            {formatCents(plan.actualCents, { whole: true })} of {formatCents(plan.plannedCents, { whole: true })} budgeted
            {!plan.isComplete && ` · heading for about ${formatCents(plan.expectedCents, { whole: true })}`}
          </p>
        </div>
      )}
    </li>
  );
}

/** Recurring charges no line picks up yet, as one-click lines. */
function Suggestion({ r }: { r: Recurring }) {
  const frequency = r.cadence === "yearly" ? "yearly" : "monthly";
  const amount = frequency === "monthly" ? r.monthlyCents : r.amountCents;
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate">{r.name}</p>
        <p className="text-xs text-muted">
          {r.cadence} · {formatCents(r.amountCents)} · last {formatDay(r.lastDay)}
        </p>
      </div>
      <form action={addSuggestedLineAction}>
        <input type="hidden" name="name" value={r.name.slice(0, 60)} />
        <input type="hidden" name="kind" value="expense" />
        <input type="hidden" name="mode" value="fixed" />
        <input type="hidden" name="amount" value={(amount / 100).toFixed(2)} />
        <input type="hidden" name="frequency" value={frequency} />
        {r.cadence !== "weekly" && r.cadence !== "every two weeks" && <input type="hidden" name="dueDay" value={Number(r.nextDay.slice(8, 10))} />}
        <input type="hidden" name="terms" value={r.name} />
        <button type="submit" className="rounded-full border border-line px-3 py-1 text-xs hover:border-muted-dim">
          Add
        </button>
      </form>
    </li>
  );
}

/** The month's budget: what's planned, what's posted and paid, and what's still to come. */
export default async function BudgetPage({ searchParams }: PageProps<"/budget">) {
  const { user } = await requireUser();
  const { db } = appContext();
  const today = todayKey();
  const current = monthOf(today);
  const month = pickMonth((await searchParams).month, current);

  const ctx = budgetContext(db, user.id, today);
  const b = buildMonth(ctx, month);
  const accounts = listAccounts(db, user.id).filter((a) => !a.gone);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const accountName = (id: number) => names.get(id);
  const state = homeState(db, user.id);
  const hasLines = ctx.lines.length > 0;

  const leftPlanned = b.plannedIncomeCents - b.plannedExpensesCents;
  const leftExpected = b.expectedIncomeCents - b.expectedExpensesCents;
  const stillDue = b.expenses.filter((p) => ["upcoming", "due_soon", "overdue", "partial"].includes(p.status));
  const overdue = b.expenses.filter((p) => p.status === "overdue").length;
  const events = month === current ? cashEvents(ctx, today, monthEnd(month)) : [];
  const toCome = events.filter((e) => e.income).reduce((n, e) => n + e.cents, 0);
  const toPay = events.filter((e) => !e.income).reduce((n, e) => n + e.cents, 0);

  // Recurring charges no line has claimed; cards without a line.
  const recent = ctx.txns.filter((t) => t.day >= addDays(today, -400));
  const claimed = new Set(recent.filter((t) => ctx.assignment.has(t.id)).map((t) => merchantKey(t)));
  const suggestions = recurringCharges(recent, today)
    .filter((r) => !claimed.has(merchantKey({ merchant: r.name, name: r.name })))
    .slice(0, 12);
  const cardsWithout = accounts.filter((a) => a.kind === "credit" && !ctx.lines.some((l) => l.mode === "card" && l.accountId === a.id));
  const formAccounts = accounts
    .filter((a) => a.kind === "cash" || a.kind === "credit")
    .map((a) => ({ id: a.id, label: `${a.name} · ${a.institutionName}`, credit: a.kind === "credit" }));

  return (
    <>
      <SiteHeader user={user} />
      <PageBody
        title="Budget"
        subtitle="Your monthly plan by hand, checked against your transactions. Bills that vary — utilities, a card's statement — are predicted from their history and the time of year."
      >
        {ctx.txns.length === 0 && (
          <section className="rounded-2xl border border-dashed border-line p-5 text-sm text-muted">
            No bank or card transactions yet, so nothing can be matched or predicted — the budget works from your own amounts
            until they come in. <Link href="/accounts" className="underline">Link accounts</Link>.
          </section>
        )}

        {hasLines && (
          <section className="rounded-2xl border border-line bg-surface p-6">
            <MonthNav month={month} href={(m) => (m === current ? "/budget" : `/budget?month=${m}`)} />
            <div className="mt-4 grid grid-cols-3 gap-4">
              <div>
                <p className="text-xs text-muted">Income</p>
                <p className="text-2xl font-bold tabular-nums">{formatCents(b.expectedIncomeCents, { whole: true })}</p>
                <p className="text-xs text-muted tabular-nums">planned {formatCents(b.plannedIncomeCents, { whole: true })}</p>
              </div>
              <div>
                <p className="text-xs text-muted">Spending</p>
                <p className="text-2xl font-bold tabular-nums">{formatCents(b.expectedExpensesCents, { whole: true })}</p>
                <p className="text-xs text-muted tabular-nums">planned {formatCents(b.plannedExpensesCents, { whole: true })}</p>
              </div>
              <div>
                <p className="text-xs text-muted">Left over</p>
                <p className={`text-2xl font-bold tabular-nums ${leftExpected >= 0 ? "text-good" : "text-danger"}`}>
                  {formatChange(leftExpected)}
                </p>
                <p className="text-xs text-muted tabular-nums">planned {formatChange(leftPlanned)}</p>
              </div>
            </div>
            <p className="mt-3 text-xs text-muted">
              {month > current
                ? "Expected: fixed amounts as planned, the rest predicted."
                : month === current
                  ? "Expected: what's posted, plus what's still to come — predicted where it varies."
                  : "What posted."}
            </p>
            {month <= current && b.billsDue > 0 && (
              <div className="mt-4 border-t border-line-soft pt-4">
                <div className="flex items-baseline justify-between text-sm">
                  <span>
                    <span className="font-medium">
                      {b.billsPaid} of {b.billsDue}
                    </span>{" "}
                    monthly bills paid
                  </span>
                  {stillDue.length > 0 && (
                    <span className="text-muted">
                      {formatCents(
                        stillDue.reduce((n, p) => n + Math.max(0, p.expectedCents - p.actualCents), 0),
                        { whole: true },
                      )}{" "}
                      still to pay
                      {overdue > 0 && <span className="text-danger"> · {overdue} overdue</span>}
                    </span>
                  )}
                </div>
                <div className="mt-2">
                  <Meter share={b.billsPaid / b.billsDue} />
                </div>
              </div>
            )}
          </section>
        )}

        {events.length > 0 && (
          <Section
            title="Still to come this month"
            subtitle={`${formatCents(toCome, { whole: true })} in, ${formatCents(toPay, { whole: true })} out — paid bills and received income left out, a card's payment for its last statement.`}
          >
            <ul className="divide-y divide-line-soft text-sm">
              {events.map((e, i) => (
                <li key={`${e.line.id}-${e.day}-${i}`} className="flex items-center gap-3 py-2">
                  <span className="w-14 shrink-0 text-xs text-muted">{e.day === today ? "Today" : formatDay(e.day)}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {e.line.name}
                    {e.note && <span className="text-xs text-muted"> · {e.note}</span>}
                  </span>
                  <span className={`tabular-nums ${e.income ? "text-good" : ""}`}>{e.income ? "+" : "−"}{formatCents(e.cents)}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {b.income.length > 0 && (
          <Section title="Income">
            <ul className="divide-y divide-line-soft text-sm">
              {b.income.map((p) => (
                <LineRow key={p.line.id} plan={p} month={month} accountName={accountName} />
              ))}
            </ul>
          </Section>
        )}

        {b.expenses.length > 0 && (
          <Section title="Bills and spending">
            <ul className="divide-y divide-line-soft text-sm">
              {b.expenses.map((p) => (
                <LineRow key={p.line.id} plan={p} month={month} accountName={accountName} />
              ))}
            </ul>
          </Section>
        )}

        <Section
          title={hasLines ? "Add a line" : "Start your budget"}
          subtitle={
            hasLines
              ? undefined
              : "Add each bill and paycheck with its monthly amount. Match words pick its transactions out — or pick them by hand on the line's page. For a credit card, add one line for “everything else on the card”: bills charged to it that have their own line don't count toward it."
          }
        >
          <Disclosure summary="New budget line" initiallyOpen={!hasLines}>
            <div className="mt-4">
              <BudgetLineForm accounts={formAccounts} />
            </div>
          </Disclosure>
        </Section>

        {(suggestions.length > 0 || cardsWithout.length > 0) && (
          <Section title="Found in your transactions" subtitle="Recurring charges no line picks up yet. Add one as it is, then adjust it on its page.">
            <ul className="divide-y divide-line-soft text-sm">
              {cardsWithout.map((a) => (
                <li key={`card-${a.id}`} className="flex items-center gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate">{a.name}</p>
                    <p className="text-xs text-muted">Credit card · everything on it no other line claims</p>
                  </div>
                  <form action={addSuggestedLineAction}>
                    <input type="hidden" name="name" value={a.name.slice(0, 60)} />
                    <input type="hidden" name="kind" value="expense" />
                    <input type="hidden" name="mode" value="card" />
                    <input type="hidden" name="amount" value="0" />
                    <input type="hidden" name="accountId" value={a.id} />
                    <input type="hidden" name="seasonal" value="holiday" />
                    <button type="submit" className="rounded-full border border-line px-3 py-1 text-xs hover:border-muted-dim">
                      Add
                    </button>
                  </form>
                </li>
              ))}
              {suggestions.map((r) => (
                <Suggestion key={`${r.name}-${r.cadence}`} r={r} />
              ))}
            </ul>
          </Section>
        )}

        <Section
          title="Where you live"
          subtitle="Sets the seasonal curve for utilities until a year of your own bills takes over — heating peaks in a cold state's winter, cooling in a hot one's summer."
        >
          <HomeStateForm state={state} />
        </Section>
      </PageBody>
    </>
  );
}
