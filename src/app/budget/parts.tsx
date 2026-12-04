import Link from "next/link";
import { addMonths, FREQUENCY_LABEL, type LinePlan, type MonthKey } from "@/lib/budget";
import { formatCents } from "@/lib/money";

/** Pieces shared by the budget and a line's page. */

const dayFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

export function formatDay(day: string) {
  return dayFormat.format(new Date(`${day}T12:00:00Z`));
}

export function formatMonth(month: MonthKey) {
  return monthFormat.format(new Date(`${month}-15T12:00:00Z`));
}

/** A month in the query string, if it's a real one within a few years; else this one. */
export function pickMonth(asked: unknown, current: MonthKey): MonthKey {
  if (typeof asked !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(asked)) return current;
  return asked >= addMonths(current, -36) && asked <= addMonths(current, 24) ? asked : current;
}

export function Section({ title, subtitle, children }: { title: string; subtitle?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="text-lg font-semibold">{title}</h2>
      {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function ordinal(n: number) {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
}

/** "1st · autopay", "Quarterly · 10th", "Card · paid the 16th". */
export function scheduleLabel(plan: LinePlan, accountName: (id: number) => string | undefined): string {
  const l = plan.line;
  const parts: string[] = [];
  if (l.mode === "card") {
    parts.push(`Everything else on ${(l.accountId && accountName(l.accountId)) || "the card"}`);
    if (l.statementCloseDay) parts.push(`statement closes the ${ordinal(l.statementCloseDay)}`);
  } else {
    if (l.frequency !== "monthly") parts.push(FREQUENCY_LABEL[l.frequency]);
    if (l.dueDay) parts.push(ordinal(l.dueDay));
    if (l.mode === "variable") parts.push("varies");
    if (l.accountId) parts.push(`on ${accountName(l.accountId) ?? "an account"}`);
    if (l.autopay) parts.push("autopay");
  }
  return parts.join(" · ");
}

type Tone = "good" | "danger" | "accent" | "muted";

/** What a line's status says, and in what color. */
export function statusOf(plan: LinePlan): { label: string; tone: Tone } {
  const due = plan.dueDay ? ` ${formatDay(plan.dueDay)}` : "";
  switch (plan.status) {
    case "paid":
      return { label: `✓ Paid${plan.paidDay ? ` ${formatDay(plan.paidDay)}` : ""}`, tone: "good" };
    case "partial":
      return { label: `Part paid · ${formatCents(plan.plannedCents - plan.actualCents)} to go`, tone: "accent" };
    case "received":
      return { label: `✓ Received${plan.paidDay ? ` ${formatDay(plan.paidDay)}` : ""}`, tone: "good" };
    case "accruing":
      return plan.cardPaymentsCents > 0
        ? { label: `✓ Card paid ${formatDay(plan.paidDay!)}`, tone: "good" }
        : { label: plan.isComplete ? "No card payment" : "Card not paid yet", tone: "muted" };
    case "due_soon":
      return { label: `Due${due}`, tone: "accent" };
    case "upcoming":
      return { label: due ? `Due${due}` : "Not paid yet", tone: "muted" };
    case "overdue":
      return { label: "Not paid · overdue", tone: "danger" };
    case "not_due":
      return { label: "Not due this month", tone: "muted" };
    case "expected":
      return { label: `Expected${due}`, tone: "muted" };
    case "missed":
      return { label: "Not received", tone: "danger" };
    case "future":
      return { label: plan.line.kind === "income" ? `Expected${due}` : due ? `Due${due}` : "Upcoming", tone: "muted" };
    case "untracked":
      return { label: "Not tracked · add match words", tone: "accent" };
  }
}

const TONE: Record<Tone, string> = {
  good: "border-good/40 bg-good/10 text-good",
  danger: "border-danger/40 bg-danger/10 text-danger",
  accent: "border-accent/40 bg-accent/10 text-accent",
  muted: "border-line text-muted",
};

export function StatusPill({ plan }: { plan: LinePlan }) {
  const s = statusOf(plan);
  return <span className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-xs ${TONE[s.tone]}`}>{s.label}</span>;
}

/** Previous and next month links around the month's name. */
export function MonthNav({ month, href }: { month: MonthKey; href: (m: MonthKey) => string }) {
  return (
    <div className="flex items-center gap-3">
      <Link href={href(addMonths(month, -1))} aria-label="Previous month" className="rounded-full border border-line px-2 text-muted hover:text-text">
        ‹
      </Link>
      <p className="text-sm font-medium">{formatMonth(month)}</p>
      <Link href={href(addMonths(month, 1))} aria-label="Next month" className="rounded-full border border-line px-2 text-muted hover:text-text">
        ›
      </Link>
    </div>
  );
}

/** A thin bar: a share of something, past 100% in red. */
export function Meter({ share }: { share: number }) {
  return (
    <div className="h-1.5 w-full rounded-full bg-surface-2">
      <div
        className={`h-1.5 rounded-full ${share > 1 ? "bg-danger" : "bg-accent"}`}
        style={{ width: `${Math.max(1, Math.min(100, Math.round(share * 100)))}%` }}
      />
    </div>
  );
}
