import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageBody, SiteHeader } from "@/components/SiteHeader";
import { BudgetLineForm, PickChargesForm, type PickRow } from "@/components/BudgetForms";
import { Disclosure } from "@/components/ui/forms";
import { deleteBudgetLineAction, resetChoicesAction } from "@/app/actions/budget";
import { requireUser } from "@/server/auth";
import { appContext } from "@/server/context";
import { budgetContext, homeState } from "@/server/budget";
import { listAccounts } from "@/server/finance";
import { cardPaymentWindow, lineCents, monthOf, planFor, REGION_LABEL } from "@/lib/budget";
import { isTransfer } from "@/lib/cash-flow";
import { addDays, todayKey } from "@/lib/local-date";
import { formatCents, formatChange } from "@/lib/money";
import { formatDay, formatMonth, Meter, MonthNav, pickMonth, scheduleLabel, Section, StatusPill } from "../parts";

export const metadata: Metadata = { title: "Budget line" };

const shortMonth = new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit", timeZone: "UTC" });

/** One line: this month's status, its prediction and history, and its charges — picked by hand if need be. */
export default async function BudgetLinePage({ params, searchParams }: PageProps<"/budget/[id]">) {
  const { user } = await requireUser();
  const { db } = appContext();
  const today = todayKey();
  const current = monthOf(today);
  const query = await searchParams;
  const month = pickMonth(query.month, current);
  const everyAccount = query.accounts === "all";

  const { id } = await params;
  const ctx = budgetContext(db, user.id, today);
  const line = ctx.lines.find((l) => l.id === Number(id));
  if (!line) notFound();
  const plan = planFor(ctx, line, month);
  const state = homeState(db, user.id);
  const accounts = listAccounts(db, user.id).filter((a) => !a.gone);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const lineNames = new Map(ctx.lines.map((l) => [l.id, l.name]));
  const card = line.mode === "card";
  const base = `/budget/${line.id}`;
  const hrefWith = (change: { month?: string; accounts?: boolean }) => {
    const q = new URLSearchParams();
    const m = change.month ?? month;
    if (m !== current) q.set("month", m);
    if (change.accounts ?? everyAccount) q.set("accounts", "all");
    return q.size ? `${base}?${q}` : base;
  };

  // The picker: the period, a week either side for early and late postings; a card's own charges unless asked for all.
  const from = addDays(plan.period.start, -7);
  const to = addDays(plan.period.end, 7);
  const candidates = ctx.txns.filter(
    (t) =>
      t.day >= from &&
      t.day <= to &&
      (line.kind === "income" ? t.amountCents < 0 : t.amountCents > 0 || !isTransfer(t)) &&
      (!card || everyAccount || t.accountId === line.accountId),
  );
  const rows: PickRow[] = candidates.map((t) => {
    const at = ctx.assignment.get(t.id);
    const chosen = ctx.manual.has(t.id);
    const elsewhere = at !== undefined && at !== line.id ? lineNames.get(at) : undefined;
    return {
      id: t.id,
      label: t.merchant || t.name,
      detail: `${formatDay(t.day)} · ${names.get(t.accountId) ?? "Account"}${t.pending ? " · pending" : ""}`,
      amount: formatChange(-t.amountCents),
      counted: at === line.id,
      note: chosen ? (ctx.manual.get(t.id) === null ? "left out by hand" : elsewhere ? `on ${elsewhere} by hand` : "by hand") : elsewhere ? `counts as ${elsewhere}` : null,
    };
  });
  const handPicked = candidates.filter((t) => ctx.manual.has(t.id) && (ctx.manual.get(t.id) === line.id || ctx.manual.get(t.id) === null));
  const highest = Math.max(1, ...plan.history.map((h) => h.cents), plan.expectedCents);
  const formAccounts = accounts
    .filter((a) => a.kind === "cash" || a.kind === "credit")
    .map((a) => ({ id: a.id, label: `${a.name} · ${a.institutionName}`, credit: a.kind === "credit" }));
  const varies = line.mode !== "fixed" && line.frequency === "monthly";

  return (
    <>
      <SiteHeader user={user} />
      <PageBody title={line.name} subtitle={scheduleLabel(plan, (id) => names.get(id))}>
        <p className="-mt-3 text-sm">
          <Link href={month === current ? "/budget" : `/budget?month=${month}`} className="text-muted hover:text-text">
            ← Budget
          </Link>
        </p>

        <section className="rounded-2xl border border-line bg-surface p-6">
          <MonthNav month={month} href={(m) => hrefWith({ month: m })} />
          <div className="mt-3">
            <StatusPill plan={plan} />
          </div>
          <div className="mt-4 grid grid-cols-3 gap-4">
            <div>
              <p className="text-xs text-muted">{line.kind === "income" ? "Received" : card ? "Charged" : "Paid"}</p>
              <p className="text-2xl font-bold tabular-nums">{formatCents(plan.actualCents)}</p>
            </div>
            <div>
              <p className="text-xs text-muted">Planned</p>
              <p className="text-2xl font-bold tabular-nums">{formatCents(plan.plannedCents)}</p>
            </div>
            {plan.isComplete ? (
              <div>
                <p className="text-xs text-muted">{line.kind === "income" ? "Over plan" : "Under plan"}</p>
                <p
                  className={`text-2xl font-bold tabular-nums ${
                    (line.kind === "income" ? plan.actualCents - plan.plannedCents : plan.plannedCents - plan.actualCents) >= 0 ? "text-good" : "text-danger"
                  }`}
                >
                  {formatChange(line.kind === "income" ? plan.actualCents - plan.plannedCents : plan.plannedCents - plan.actualCents)}
                </p>
              </div>
            ) : (
              <div>
                <p className="text-xs text-muted">Expected</p>
                <p className="text-2xl font-bold tabular-nums">{formatCents(plan.expectedCents)}</p>
              </div>
            )}
          </div>
          {card && (
            <div className="mt-4 space-y-2 text-sm">
              <Meter share={plan.plannedCents ? plan.actualCents / plan.plannedCents : 0} />
              <p className="text-muted">
                Statement {formatDay(plan.period.start)} – {formatDay(plan.period.end)}. Charges with their own line — a bill
                charged to this card — count there instead.
                {plan.cardPaymentsCents > 0 &&
                  ` ${formatCents(plan.cardPaymentsCents)} paid to the card ${
                    plan.dueDay
                      ? `toward the ${formatDay(plan.dueDay)} due date (since ${formatDay(cardPaymentWindow(plan.line, month).start)})`
                      : `in ${formatMonth(month)}`
                  }, last on ${formatDay(plan.paidDay!)}.`}
              </p>
            </div>
          )}
        </section>

        {varies && (
          <Section title="Prediction" subtitle={plan.explanation}>
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div>
                <p className="text-xs text-muted">Predicted</p>
                <p className="text-xl font-semibold tabular-nums">{formatCents(plan.predictedCents)}</p>
              </div>
              <div>
                <p className="text-xs text-muted">Likely range</p>
                <p className="tabular-nums">
                  {formatCents(plan.lowCents, { whole: true })} – {formatCents(plan.highCents, { whole: true })}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted">Confidence</p>
                <p className="capitalize">{plan.confidence}</p>
                <p className="text-xs text-muted">{plan.historyCount} past periods</p>
              </div>
            </div>
            {line.seasonal !== "none" && (
              <p className="mt-3 text-xs text-muted">
                Seasonal curve for a {REGION_LABEL[ctx.region]} climate
                {!state && " — set your state on the Budget page for a closer one"}.
              </p>
            )}
          </Section>
        )}

        {plan.history.length > 0 && (
          <Section title="Past periods" subtitle="Oldest at the bottom. Pick one to see and change its charges.">
            <ul className="space-y-2 text-sm">
              {[...plan.history].reverse().map((h) => {
                const m = monthOf(h.end);
                return (
                  <li key={h.start}>
                    <Link href={hrefWith({ month: m })} className="flex items-center gap-3 hover:opacity-80">
                      <span className="w-16 shrink-0 text-muted">{shortMonth.format(new Date(`${m}-15T12:00:00Z`))}</span>
                      <span className="flex-1">
                        <Meter share={h.cents / highest} />
                      </span>
                      <span className="w-24 text-right tabular-nums">{formatCents(h.cents, { whole: true })}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </Section>
        )}

        <Section
          title="Charges"
          subtitle={`${formatDay(from)} – ${formatDay(to)}: the period, and a week either side for early or late postings.`}
        >
          {card && (
            <p className="mb-3 text-sm">
              <Link href={hrefWith({ accounts: !everyAccount })} className="text-muted underline hover:text-text">
                {everyAccount ? "Only this card's charges" : "Show every account's charges"}
              </Link>
            </p>
          )}
          <PickChargesForm lineId={line.id} rows={rows} />
          {handPicked.length > 0 && (
            <form action={resetChoicesAction} className="mt-3">
              <input type="hidden" name="lineId" value={line.id} />
              <input type="hidden" name="transactionIds" value={handPicked.map((t) => t.id).join(",")} />
              <button type="submit" className="text-xs text-muted underline hover:text-text">
                Undo choices made by hand here ({handPicked.length}) — back to matching
              </button>
            </form>
          )}
          {plan.txns.length > 0 && (
            <p className="mt-3 text-xs text-muted">
              Counting {plan.txns.length} in the period: {formatCents(plan.txns.reduce((n, t) => n + lineCents(line, t), 0))}.
            </p>
          )}
        </Section>

        <Section title="Edit">
          <Disclosure summary="Change this line" initiallyOpen={false}>
            <div className="mt-4">
              <BudgetLineForm line={line} accounts={formAccounts} />
            </div>
          </Disclosure>
          <form action={deleteBudgetLineAction} className="mt-6 border-t border-line-soft pt-4">
            <input type="hidden" name="lineId" value={line.id} />
            <button type="submit" className="rounded-full border border-danger/50 px-4 py-2 text-sm text-danger hover:bg-danger/10">
              Delete this line
            </button>
            <p className="mt-2 text-xs text-muted">Its transactions stay; they just stop counting toward the budget.</p>
          </form>
        </Section>
      </PageBody>
    </>
  );
}
