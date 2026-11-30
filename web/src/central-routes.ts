export const workspaceRoot = "/workspace";
export const projectLink = (project: string) => `${workspaceRoot}/${encodeURIComponent(project)}`;
export const issueLink = (project: string, issue: string) => `${projectLink(project)}/${encodeURIComponent(issue)}`;
export const boardLink = (project: string) => `${projectLink(project)}/-/board`;
export const issueArchiveLink = (project: string) => `${projectLink(project)}/-/archive`;
export const projectActivityLink = (project: string) => `${projectLink(project)}/-/project-activity`;
export const budgetLink = (project: string) => `${projectLink(project)}/-/budget`;
export const issueTemplatesLink = (project: string) => `${projectLink(project)}/-/templates`;
export const newIssueLink = (project = "") => `${projectLink(project || "-")}/-/new-issue`;
export const newSubIssueLink = (project: string, issue: string) => `${newIssueLink(project)}?${new URLSearchParams({ parent: issue })}`;
export const devicesLink = (project: string) => `${projectLink(project)}/-/devices`;
export const runtimeLink = devicesLink("-");
export const deviceSetupLink = (project: string) => `${devicesLink(project)}/register`;
export const executorSetupLink = (project: string) => `${devicesLink(project)}/executor`;
export const reviewWorkerSetupLink = (project: string, device?: string) =>
  `${devicesLink(project)}/review-workers${device ? `/${encodeURIComponent(device)}` : ""}`;
export type RuntimeSetup = "register" | "executor" | "review-workers";
export const taskGroupsLink = `${workspaceRoot}/-/-/task-groups`;
export const myIssuesLink = `${workspaceRoot}/-/-/my-issues`;
export const notificationsLink = `${workspaceRoot}/-/-/notifications`;
export const allNotificationsLink = `${notificationsLink}/all`;
export const workLink = `${workspaceRoot}/-/-/work`;
export const attentionLink = `${workLink}/attention`;
export const queuedWorkLink = `${workLink}/queued`;
export const queuedWorkFor = (project: string, kind: "implementation" | "review") =>
  queuedWorkLink + "?" + new URLSearchParams({ project, kind });
export const workViews = { attention: attentionLink, queued: queuedWorkLink, all: workLink };
export type WorkView = keyof typeof workViews;
export const taskGroupLink = (id: string) => `${taskGroupsLink}/${encodeURIComponent(id)}`;
export type IssueSection = "overview" | "activity" | "implementation" | "review";
export const issueSectionLink = (project: string, issue: string, section: IssueSection) =>
  section === "overview" ? issueLink(project, issue) : `${issueLink(project, issue)}/${section}`;
export const issueActivityEventLink = (project: string, issue: string, eventId: string) =>
  `${issueSectionLink(project, issue, "activity")}?${new URLSearchParams({ at: eventId })}`;
export const implementationLink = (project: string, issue: string, id: string) =>
  `${issueSectionLink(project, issue, "implementation")}/${encodeURIComponent(id)}`;
export const implementationSessionLink = (project: string, issue: string, task: string, session: string) =>
  `${implementationLink(project, issue, task)}/sessions/${encodeURIComponent(session)}`;
export const reviewLink = (project: string, issue: string, id: string) =>
  `${issueSectionLink(project, issue, "review")}/${encodeURIComponent(id)}`;
export const taskQuestionLink = (task: string, question: string) => `${task}?${new URLSearchParams({ question })}`;

interface WorkspaceRoute {
  project: string;
  issue: string;
  devices: boolean;
  board?: true;
  archive?: true;
  projectActivity?: true;
  budget?: true;
  templates?: true;
  newIssue?: true;
  myIssues?: true;
  notifications?: "unread" | "all";
  runtimeSetup?: RuntimeSetup;
  runtimeDevice?: string;
  work?: WorkView;
  taskGroups?: true;
  taskGroup?: string;
  issueSection?: IssueSection;
  implementation?: string;
  implementationSession?: string;
  review?: string;
}

export function workspaceRoute(pathname: string): WorkspaceRoute {
  try {
    const parts = pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
    const [, , project = "", issue = "", section, id, subsection, session] = parts;
    if (project === "-" && issue === "-" && section === "notifications") {
      if (parts.length === 5) return { project: "", issue: "", devices: false, notifications: "unread" };
      if (parts.length === 6 && id === "all") return { project: "", issue: "", devices: false, notifications: "all" };
    }
    if (project === "-" && issue === "-" && section === "my-issues" && parts.length === 5) {
      return { project: "", issue: "", devices: false, myIssues: true };
    }
    if (project && project !== "-" && issue === "-" && section === "board" && parts.length === 5) {
      return { project, issue: "", devices: false, board: true };
    }
    if (project && project !== "-" && issue === "-" && section === "archive" && parts.length === 5) {
      return { project, issue: "", devices: false, archive: true };
    }
    if (project && project !== "-" && issue === "-" && section === "project-activity" && parts.length === 5) {
      return { project, issue: "", devices: false, projectActivity: true };
    }
    if (project && project !== "-" && issue === "-" && section === "budget" && parts.length === 5) {
      return { project, issue: "", devices: false, budget: true };
    }
    if (project && project !== "-" && issue === "-" && section === "templates" && parts.length === 5) {
      return { project, issue: "", devices: false, templates: true };
    }
    if (project && issue === "-" && section === "new-issue" && parts.length === 5) {
      return { project: project === "-" ? "" : project, issue: "", devices: false, newIssue: true };
    }
    if (project && issue === "-" && section === "devices") {
      if (parts.length === 5) return { project: project === "-" ? "" : project, issue: "", devices: true };
      if (project !== "-" && parts.length === 6 && (id === "register" || id === "executor" || id === "review-workers")) {
        return { project, issue: "", devices: true, runtimeSetup: id };
      }
      if (project !== "-" && parts.length === 7 && id === "review-workers" && subsection) {
        return { project, issue: "", devices: true, runtimeSetup: id, runtimeDevice: subsection };
      }
    }
    if (project === "-" && issue === "-" && section === "work") {
      if (parts.length === 5) return { project: "", issue: "", devices: false, work: "all" };
      if (parts.length === 6 && (id === "attention" || id === "queued")) {
        return { project: "", issue: "", devices: false, work: id };
      }
    }
    if (project === "-" && issue === "-" && section === "task-groups" && (parts.length === 5 || parts.length === 6 && id)) {
      return { project: "", issue: "", devices: false, taskGroups: true, taskGroup: id };
    }
    if (project && issue) {
      if (parts.length === 5 && (section === "activity" || section === "implementation" || section === "review")) {
        return { project, issue, devices: false, issueSection: section };
      }
      if (parts.length === 6 && id && (section === "implementation" || section === "review")) {
        return { project, issue, devices: false, issueSection: section, [section]: id };
      }
      if (parts.length === 8 && section === "implementation" && id && subsection === "sessions" && session) {
        return { project, issue, devices: false, issueSection: section, implementation: id, implementationSession: session };
      }
    }
    return { project, issue, devices: false };
  } catch {
    return { project: "", issue: "", devices: false };
  }
}
