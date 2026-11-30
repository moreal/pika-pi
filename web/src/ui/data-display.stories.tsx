import preview from "../../.storybook/preview";
import { Badge } from "./badge";
import { EmptyState } from "./empty-state";
import { Entity } from "./entity";
import { Skeleton } from "./skeleton";
import { Status } from "./status";
import { Surface } from "./surface";
import { DataTable, textColumn } from "./table";
import { Text } from "./text";

const columns = [textColumn("Issue"), textColumn("Status"), textColumn("Assignee")];

const meta = preview.meta({
  title: "Components/Data display",
});

export const BadgesAndStatus = meta.story({
  render: () => <div class="catalog-row">
    <Badge>Backend</Badge>
    <Status phase="waiting" label="Waiting for input" />
    <Status phase="running" label="Implementing" />
    <Status phase="completed" kind="implementation" commitSha="8fd31d9" />
    <Status phase="failed" label="Changes requested" />
  </div>,
});

export const EntityRows = meta.story({
  render: () => <Surface bordered padding="none">
    <Entity title={<a href="#pik-142">PIK-142 · Preserve repair-loop evidence across candidates</a>}
      description="The issue title can wrap without pushing status or actions outside the row."
      metadata="Updated 4m ago · 3 review rounds" status={<Status phase="running" label="In progress" />} />
    <Entity title={<a href="#pik-141">PIK-141 · Add catalog packaging</a>}
      metadata="Unassigned · No due date" status={<Status phase="queued" label="Queued" />} />
  </Surface>,
});

export const TableReady = meta.story({
  render: () => <DataTable label="Issues" columns={columns} density="high">
    <tr><th scope="row"><a href="#pik-142">PIK-142 · Repair loop</a></th><td><Status phase="running" label="In progress" /></td><td>Moreal</td></tr>
    <tr><th scope="row"><a href="#pik-141">PIK-141 · Design catalog</a></th><td><Status phase="queued" label="Queued" /></td><td>Unassigned</td></tr>
  </DataTable>,
});

export const TableLoading = meta.story({ render: () => <DataTable label="Issues" columns={columns} state={{ kind: "loading" }} /> });
export const TableEmpty = meta.story({ render: () => <DataTable label="Issues" columns={columns} state={{ kind: "empty", label: "No matching issues" }} /> });
export const TableError = meta.story({ render: () => <DataTable label="Issues" columns={columns} state={{ kind: "error", label: "Issues could not be loaded. Try again." }} /> });

export const LoadingGeometry = meta.story({
  render: () => <div class="catalog-stack" role="status">
    <span class="visually-hidden">Loading issue details</span>
    <Skeleton />
    <Skeleton />
    <Skeleton shape="block" />
  </div>,
});

export const EmptyStates = meta.story({
  render: () => <div class="catalog-grid">
    <EmptyState title="No issues yet" description="Create the first issue to begin planning work." />
    <EmptyState compact title="No matching issues" description="Clear the active filters to return to the full collection." />
  </div>,
});

export const SurfaceHierarchy = meta.story({
  render: () => <Surface variant="canvas" padding="spacious">
    <Text role="section">Spacing before another card</Text>
    <Text tone="secondary">Resting work uses canvas contrast and one bordered surface. Shadows are reserved for floating UI.</Text>
    <Surface bordered><Text>This is the only resting work surface in the group.</Text></Surface>
  </Surface>,
});
