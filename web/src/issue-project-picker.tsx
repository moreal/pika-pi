import type { CentralClient, Project } from "./central-api";
import { newIssueLink } from "./central-routes";
import { ProjectSearch } from "./project-search";

export function IssueProjectPicker(props: {
  client: CentralClient;
  projects?: Project[];
  onFollow: (event: MouseEvent, path: string) => void;
  onPick: (path: string) => void;
}) {
  return <section class="card issue-detail issue-create-panel" aria-labelledby="issue-create-project-heading">
    <h2 id="issue-create-project-heading">Choose a project</h2>
    <ProjectSearch client={props.client} projects={props.projects} onFirst={(project) => props.onPick(newIssueLink(project.id))}
      renderChoice={(project) => <a href={newIssueLink(project.id)} onClick={(event) => props.onFollow(event, newIssueLink(project.id))}>
        <span><strong>{project.name}</strong><small>{project.id}</small></span>
      </a>} />
  </section>;
}
