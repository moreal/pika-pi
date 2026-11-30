import { Show } from "solid-js";
import type { Issue } from "./central-api";

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });

export function calendarToday() {
  const now = new Date();
  return [String(now.getFullYear()).padStart(4, "0"), String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")].join("-");
}

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function dueDateText(isoDate: string) {
  return dateFormatter.format(new Date(`${isoDate}T00:00:00Z`));
}

export function IssueDueDate(props: { issue: Pick<Issue, "due_date" | "status"> }) {
  const isOverdue = (date: string) => props.issue.status !== "done" && props.issue.status !== "canceled" && date < calendarToday();
  return <Show when={props.issue.due_date}>{(date) =>
    <time class="issue-due" data-overdue={isOverdue(date()) || undefined} datetime={date()}>
      {isOverdue(date()) ? "Overdue · " : "Due "}{dueDateText(date())}
    </time>}
  </Show>;
}
