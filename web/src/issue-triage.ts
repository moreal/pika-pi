export const issueStatuses = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  done: "Done",
  canceled: "Canceled",
};

export const issuePriorities = {
  none: "No priority",
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

export const issueDueFilters = {
  overdue: "Overdue",
  today: "Due today",
  upcoming: "Upcoming",
  none: "No due date",
};

export const issueAssigneeFilters = {
  me: "Assigned to me",
  assigned: "Assigned",
  unassigned: "Unassigned",
};

export const issueSorts = {
  id: "Issue ID",
  updated: "Recently updated",
  priority: "Highest priority",
  due_date: "Earliest due date",
};

export type IssueStatus = keyof typeof issueStatuses;
export type IssuePriority = keyof typeof issuePriorities;
export type IssueDueFilter = keyof typeof issueDueFilters;
export type IssueAssigneeFilter = keyof typeof issueAssigneeFilters;
export type IssueSort = keyof typeof issueSorts;

export const isIssueStatus = (value: unknown): value is IssueStatus =>
  typeof value === "string" && Object.hasOwn(issueStatuses, value);

export const isIssuePriority = (value: unknown): value is IssuePriority =>
  typeof value === "string" && Object.hasOwn(issuePriorities, value);

export const isIssueDueFilter = (value: unknown): value is IssueDueFilter =>
  typeof value === "string" && Object.hasOwn(issueDueFilters, value);

export const isIssueAssigneeFilter = (value: unknown): value is IssueAssigneeFilter =>
  typeof value === "string" && Object.hasOwn(issueAssigneeFilters, value);

export const isIssueSort = (value: unknown): value is IssueSort =>
  typeof value === "string" && Object.hasOwn(issueSorts, value);

export interface IssueTriage {
  status: IssueStatus;
  priority: IssuePriority;
}

export type IssueTriageChange = Partial<IssueTriage> & { dueDate?: string | null };

export interface IssueFilters extends Partial<IssueTriage> {
  q?: string;
  blocked?: boolean;
  label?: string;
  due?: IssueDueFilter;
  assignee?: IssueAssigneeFilter;
  sort?: IssueSort;
}

export function issueBlockedFilter(value: FormDataEntryValue | null) {
  return value === "true" ? true : value === "false" ? false : undefined;
}

export function issueFilters(params: URLSearchParams | FormData): IssueFilters {
  const status = params.get("status");
  const priority = params.get("priority");
  const q = params.get("q");
  const blocked = params.get("blocked");
  const label = params.get("label");
  const due = params.get("due");
  const assignee = params.get("assignee");
  const sort = params.get("sort");
  return {
    status: isIssueStatus(status) ? status : undefined,
    priority: isIssuePriority(priority) ? priority : undefined,
    q: typeof q === "string" ? q.trim() || undefined : undefined,
    blocked: issueBlockedFilter(blocked),
    label: typeof label === "string" ? label || undefined : undefined,
    due: isIssueDueFilter(due) ? due : undefined,
    assignee: isIssueAssigneeFilter(assignee) ? assignee : undefined,
    sort: isIssueSort(sort) && sort !== "id" ? sort : undefined,
  };
}

export function issueQuery(filters: IssueFilters, after?: string) {
  const query = new URLSearchParams();
  if (filters.q) query.set("q", filters.q);
  if (filters.status) query.set("status", filters.status);
  if (filters.priority) query.set("priority", filters.priority);
  if (filters.blocked !== undefined) query.set("blocked", String(filters.blocked));
  if (filters.label) query.set("label", filters.label);
  if (filters.due) query.set("due", filters.due);
  if (filters.assignee) query.set("assignee", filters.assignee);
  if (filters.sort && filters.sort !== "id") query.set("sort", filters.sort);
  if (after) query.set("after", after);
  return query.size ? `?${query}` : "";
}
