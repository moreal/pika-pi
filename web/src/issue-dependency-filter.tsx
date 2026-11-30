import { issueBlockedFilter } from "./issue-triage";

export function IssueDependencyFilter(props: { blocked?: boolean; onChange?: (blocked: boolean | undefined) => void }) {
  return <label class="field">Dependencies
    <select class="input" name="blocked" value={props.blocked === undefined ? "" : String(props.blocked)}
      onChange={(event) => props.onChange?.(issueBlockedFilter(event.currentTarget.value))}>
      <option value="">Any dependencies</option>
      <option value="true">Blocked</option>
      <option value="false">No open blockers</option>
    </select>
  </label>;
}
