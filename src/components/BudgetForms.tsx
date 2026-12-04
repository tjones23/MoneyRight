"use client";

import { useActionState, useState } from "react";
import { pickChargesAction, saveBudgetLineAction, saveHomeStateAction } from "@/app/actions/budget";
import { Field, FormMessage, Submit } from "@/components/ui/forms";
import { SEASONAL_LABEL, STATES, type BudgetLine, type LineKind, type LineMode } from "@/lib/budget";

/** Adding and editing budget lines, picking their charges, and the home state. */

const selectClass =
  "mt-1 block w-full rounded-lg border border-line bg-surface-2 px-3 py-2 text-base outline-none focus:border-accent";

function Select({ label, hint, children, ...props }: { label: string; hint?: string } & React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      <select {...props} className={selectClass}>
        {children}
      </select>
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function BudgetLineForm({
  line,
  accounts,
}: {
  /** Editing this line; without it, adding one. */
  line?: BudgetLine;
  accounts: { id: number; label: string; credit: boolean }[];
}) {
  const [state, action] = useActionState(saveBudgetLineAction, {});
  const [kind, setKind] = useState<LineKind>(line?.kind ?? "expense");
  const [mode, setMode] = useState<LineMode>(line?.mode ?? "fixed");
  const cards = accounts.filter((a) => a.credit);
  const card = kind === "expense" && mode === "card";
  const money = (cents: number | undefined) => (cents === undefined ? undefined : (cents / 100).toFixed(2));

  return (
    <form action={action} className="space-y-4">
      <FormMessage error={state.error} done={state.done} />
      {line && <input type="hidden" name="lineId" value={line.id} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" name="name" defaultValue={line?.name} placeholder={card ? "Chase" : "Mortgage"} required maxLength={60} />
        <Select label="It's" name="kind" value={kind} onChange={(e) => setKind(e.target.value as LineKind)}>
          <option value="expense">Spending — a bill, or a card</option>
          <option value="income">Income</option>
        </Select>
        <Select
          label="The amount"
          name="mode"
          value={kind === "income" && mode === "card" ? "fixed" : mode}
          onChange={(e) => setMode(e.target.value as LineMode)}
        >
          <option value="fixed">Is the same each time</option>
          <option value="variable">Varies — predict it from history</option>
          {kind === "expense" && <option value="card">Is everything else on a credit card</option>}
        </Select>
        <Field
          label={card || mode === "variable" ? "Your estimate per month" : "Amount each time"}
          name="amount"
          inputMode="decimal"
          defaultValue={money(line?.amountCents)}
          placeholder={card ? "1,400" : "110"}
          required
          hint={mode === "variable" || card ? "Used until there's history to predict from." : undefined}
        />
        {card ? (
          <>
            <Select label="Card" name="accountId" defaultValue={line?.accountId ?? ""} required>
              <option value="" disabled>
                {cards.length ? "Pick a card" : "No credit cards linked"}
              </option>
              {cards.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </Select>
            <Field
              label="Statement closes on day (optional)"
              name="statementCloseDay"
              inputMode="numeric"
              defaultValue={line?.statementCloseDay ?? undefined}
              placeholder="e.g. 22"
              hint="Blank budgets the card by calendar month."
            />
            <Field
              label="Paid on day (optional)"
              name="dueDay"
              inputMode="numeric"
              defaultValue={line?.dueDay ?? undefined}
              placeholder="16"
              hint="When you pay the card; blank uses the day you paid it last."
            />
          </>
        ) : (
          <>
            <Select label="How often" name="frequency" defaultValue={line?.frequency ?? "monthly"}>
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly</option>
              <option value="yearly">Yearly</option>
            </Select>
            <Field
              label={kind === "income" ? "Arrives on day (optional)" : "Due on day (optional)"}
              name="dueDay"
              inputMode="numeric"
              defaultValue={line?.dueDay ?? undefined}
              placeholder="1"
              hint={kind === "income" ? "Blank: the days it arrived last month, so twice-monthly pay works." : undefined}
            />
            <Field
              label="Matches transactions containing"
              name="terms"
              defaultValue={line?.terms.join(", ")}
              placeholder={kind === "income" ? "Payroll" : "Rocket Mortgage, ROCKET"}
              hint="Words from the bank's description, comma-separated. Or leave blank and pick charges by hand."
            />
            <Select
              label="Only from account (optional)"
              name="accountId"
              defaultValue={line?.accountId ?? ""}
              hint={kind === "expense" ? "A bill charged to a card counts here, not toward that card's line." : undefined}
            >
              <option value="">Any account</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </Select>
          </>
        )}
        {kind === "expense" && (mode === "variable" || card) && (
          <Select label="Through the year" name="seasonal" defaultValue={line?.seasonal ?? (card ? "holiday" : "none")}>
            {Object.entries(SEASONAL_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        )}
      </div>
      {kind === "expense" && !card && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="autopay" defaultChecked={line?.autopay} className="accent-accent" />
          Paid automatically (ACH or autopay)
        </label>
      )}
      <Submit>{line ? "Save" : "Add line"}</Submit>
    </form>
  );
}

export interface PickRow {
  id: number;
  label: string;
  detail: string;
  amount: string;
  counted: boolean;
  /** Placed by hand, here or elsewhere, or left out. */
  note: string | null;
}

/** Tick the charges that count toward this line. */
export function PickChargesForm({ lineId, rows }: { lineId: number; rows: PickRow[] }) {
  const [state, action] = useActionState(pickChargesAction, {});
  if (rows.length === 0) return <p className="text-sm text-muted">No transactions in this period.</p>;
  return (
    <form action={action} className="space-y-3">
      <FormMessage error={state.error} done={state.done} />
      <input type="hidden" name="lineId" value={lineId} />
      <ul className="max-h-[32rem] divide-y divide-line-soft overflow-y-auto rounded-lg border border-line-soft text-sm">
        {rows.map((r) => (
          <li key={r.id}>
            <input type="hidden" name="shown" value={r.id} />
            <label className="flex items-center gap-3 px-3 py-2">
              <input type="checkbox" name="counted" value={r.id} defaultChecked={r.counted} className="accent-accent" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{r.label}</span>
                <span className="block text-xs text-muted">
                  {r.detail}
                  {r.note && ` · ${r.note}`}
                </span>
              </span>
              <span className="tabular-nums">{r.amount}</span>
            </label>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">
        Ticked charges count toward this line, whatever matched them before. Unticking one that counts here leaves it out of
        the budget.
      </p>
      <Submit tone="quiet">Save charges</Submit>
    </form>
  );
}

export function HomeStateForm({ state: current }: { state: string | null }) {
  const [state, action] = useActionState(saveHomeStateAction, {});
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <div className="min-w-56 flex-1">
        <Select label="Home state" name="state" defaultValue={current ?? ""}>
          <option value="">Not set</option>
          {STATES.map((s) => (
            <option key={s.code} value={s.code}>
              {s.name}
            </option>
          ))}
        </Select>
      </div>
      <Submit tone="quiet">Save</Submit>
      <div className="basis-full">
        <FormMessage error={state.error} done={state.done} />
      </div>
    </form>
  );
}
