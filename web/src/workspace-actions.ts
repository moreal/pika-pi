import {
  attentionLink, boardLink, budgetLink, deviceSetupLink, devicesLink, executorSetupLink, issueSectionLink,
  issueTemplatesLink, myIssuesLink, newIssueLink, newSubIssueLink, notificationsLink, projectActivityLink, projectLink, queuedWorkLink,
  reviewWorkerSetupLink, runtimeLink, taskGroupsLink, workspaceRoot,
} from "./central-routes";

export interface WorkspaceAction {
  label: string;
  path: string;
  scope: "Issue" | "Project" | "Workspace";
  keywords: string;
}

export function workspaceActions({ project, issue }: { project: string; issue: string }): WorkspaceAction[] {
  return [
    { label: "New issue", path: newIssueLink(project), scope: project ? "Project" : "Workspace", keywords: "create add task" },
    ...(project && issue ? [
      { label: "Issue activity", path: issueSectionLink(project, issue, "activity"), scope: "Issue", keywords: "comments discussion history" },
      { label: "Issue implementation", path: issueSectionLink(project, issue, "implementation"), scope: "Issue", keywords: "tasks code execution" },
      { label: "Issue reviews", path: issueSectionLink(project, issue, "review"), scope: "Issue", keywords: "patch review" },
      { label: "New sub-issue", path: newSubIssueLink(project, issue), scope: "Issue", keywords: "create child issue" },
      { label: "Issue overview", path: issueSectionLink(project, issue, "overview"), scope: "Issue", keywords: "details description" },
    ] satisfies WorkspaceAction[] : []),
    ...(project ? [
      { label: "Project issues", path: projectLink(project), scope: "Project", keywords: "list backlog" },
      { label: "Issue board", path: boardLink(project), scope: "Project", keywords: "kanban columns status" },
      { label: "Project activity", path: projectActivityLink(project), scope: "Project", keywords: "recent changes comments history" },
      { label: "Issue templates", path: issueTemplatesLink(project), scope: "Project", keywords: "manage reusable defaults" },
      { label: "Model settings", path: budgetLink(project), scope: "Project", keywords: "budget rates usage" },
      { label: "Register Device", path: deviceSetupLink(project), scope: "Project", keywords: "enroll hardware host worker" },
      { label: "Connect project executor", path: executorSetupLink(project), scope: "Project", keywords: "register worker implementation runtime" },
      { label: "Configure review workers", path: reviewWorkerSetupLink(project), scope: "Project", keywords: "connect setup runtime model" },
    ] satisfies WorkspaceAction[] : []),
    { label: "Work inbox", path: attentionLink, scope: "Workspace", keywords: "attention questions queued tasks" },
    { label: "Queued tasks", path: queuedWorkLink, scope: "Workspace", keywords: "work inbox pending queue" },
    { label: "My issues", path: myIssuesLink, scope: "Workspace", keywords: "assigned to me" },
    { label: "Notifications", path: notificationsLink, scope: "Workspace", keywords: "unread updates" },
    { label: "Task groups", path: taskGroupsLink, scope: "Workspace", keywords: "batch multi project tasks" },
    { label: "Devices and workers", path: project ? devicesLink(project) : runtimeLink, scope: project ? "Project" : "Workspace", keywords: "executor runtime register" },
    { label: "All projects", path: workspaceRoot, scope: "Workspace", keywords: "projects home" },
  ];
}

export function matchingWorkspaceActions(actions: WorkspaceAction[], query: string) {
  if (!query) return actions;
  const terms = query.split(/\s+/);
  const rank = (action: WorkspaceAction) => {
    const label = action.label.toLowerCase();
    if (label === query) return 0;
    if (label.startsWith(query)) return 1;
    if (terms.every((term) => label.includes(term))) return 2;
    return terms.every((term) => `${label} ${action.keywords}`.includes(term)) ? 3 : 4;
  };
  return actions.map((action) => ({ action, rank: rank(action) }))
    .filter((entry) => entry.rank < 4)
    .sort((left, right) => left.rank - right.rank)
    .map(({ action }) => action);
}
