import { createUniqueId } from "solid-js";

const fieldName = "criteria";
const maxCriteria = 8;
const maxCriterionBytes = 512;

export function reviewCriteria(form: FormData) {
  const input = form.get(fieldName);
  const criteria = typeof input === "string"
    ? input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  if (criteria.length > maxCriteria) throw new Error(`Enter up to ${maxCriteria} acceptance criteria.`);
  if (new Set(criteria).size !== criteria.length) throw new Error("Enter each acceptance criterion only once.");
  if (criteria.some((criterion) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(criterion))) {
    throw new Error("Use plain text for acceptance criteria.");
  }
  const encoder = new TextEncoder();
  if (criteria.some((criterion) => encoder.encode(criterion).length > maxCriterionBytes)) {
    throw new Error(`Each acceptance criterion must be at most ${maxCriterionBytes} bytes.`);
  }
  return criteria;
}

export function ReviewCriteriaField(props: { disabled?: boolean; value?: string; onInput?: (value: string) => void }) {
  const id = createUniqueId();
  const guidance = `${id}-guidance`;
  return <div class="field">
    <label for={id}>Acceptance criteria (optional)</label>
    <textarea id={id} name={fieldName} rows={3} class="input" disabled={props.disabled}
      value={props.value} aria-describedby={guidance} onInput={(event) => props.onInput?.(event.currentTarget.value)} />
    <small id={guidance}>Enter one per line, up to {maxCriteria}. Leave blank to have the planner propose criteria.</small>
  </div>;
}
