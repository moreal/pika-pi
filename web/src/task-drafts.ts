import { createEffect, createSignal, on, onCleanup } from "solid-js";
import type { IssueInput, WorkspaceMember } from "./central-api";
import { createFileDraftStore, discardSavedFileDrafts } from "./file-draft-storage";
import { isCalendarDate } from "./issue-due-date";
import { isIssuePriority, isIssueStatus } from "./issue-triage";

export interface IssueDraft extends IssueInput {
  generatedId: string;
  customId: string;
}

export interface ImplementationDraft {
  outcome?: string;
  constraints?: string;
  criteria?: string;
  files?: File[];
}

export interface ReviewDraft {
  revision?: string;
  workflow?: string;
  sourceOnly?: boolean;
  sourceSnapshot?: string;
  prompt?: string;
  criteria?: string;
  patch?: File;
}

export type CommentMention = Pick<WorkspaceMember, "id" | "name">;
export type AnswerSubmission = "sending" | "sent";

type CommentDraft = { id: string; body: string; mentions: CommentMention[] } & (
  | { kind: "draft" | "posting" }
  | { kind: "failed"; message: string }
);

type StoredComment = Pick<CommentDraft, "id" | "body" | "mentions">;
const itemKey = "pika-pi.comment-drafts.v1";
const answerKey = "pika-pi.answer-drafts.v1";
const issueKey = "pika-pi.issue-drafts.v1";
const savedDraftLimit = 40;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStoredComment(value: unknown): value is StoredComment {
  return isObject(value) && typeof value.id === "string" && uuid.test(value.id) &&
    typeof value.body === "string" && value.body.length <= 16_384 &&
    Array.isArray(value.mentions) && value.mentions.length <= 10 &&
    value.mentions.every((member) => isObject(member) && typeof member.id === "string" && uuid.test(member.id) &&
      typeof member.name === "string" && member.name.length <= 256);
}

function isIssueDraft(value: unknown): value is IssueDraft {
  return isObject(value) && typeof value.generatedId === "string" && uuid.test(value.generatedId) &&
    typeof value.customId === "string" && value.customId.length <= 128 &&
    typeof value.title === "string" && value.title.length <= 512 &&
    typeof value.description === "string" && value.description.length <= 32_768 &&
    typeof value.criteria === "string" && value.criteria.length <= 16_384 &&
    isIssueStatus(value.status) && isIssuePriority(value.priority) &&
    (value.dueDate == null || isCalendarDate(value.dueDate));
}

function optionalText(value: unknown, limit: number): boolean {
  return value === undefined || typeof value === "string" && value.length <= limit;
}

function isImplementationDraft(value: unknown): value is ImplementationDraft {
  return isObject(value) && optionalText(value.outcome, 16_384) && optionalText(value.constraints, 16_384) &&
    optionalText(value.criteria, 16_384) && (value.files === undefined || Array.isArray(value.files) && value.files.length <= 8 &&
      value.files.every((file) => file instanceof File) &&
      value.files.reduce((size, file) => size + file.size, 0) <= 64 * 1024);
}

function isReviewDraft(value: unknown): value is ReviewDraft {
  return isObject(value) && optionalText(value.revision, 128) && optionalText(value.workflow, 128) &&
    optionalText(value.sourceSnapshot, 64) && optionalText(value.prompt, 8_192) && optionalText(value.criteria, 16_384) &&
    (value.sourceOnly === undefined || typeof value.sourceOnly === "boolean") &&
    (value.patch === undefined || value.patch instanceof File && value.patch.size <= 512 * 1024);
}

function discardSavedDrafts(key: string) {
  try { sessionStorage.removeItem(key); } catch {}
}

export function discardSavedWorkspaceDrafts() {
  discardSavedDrafts(itemKey);
  discardSavedDrafts(answerKey);
  discardSavedDrafts(issueKey);
  discardSavedFileDrafts();
}

type DraftPersistence<T> = {
  key: string;
  restore: (key: string, value: unknown) => T | undefined;
  serialize: (value: T) => unknown;
};

function restoreDrafts<T>(scope: string, persistence: DraftPersistence<T>) {
  const restored = new Map<string, T>();
  try {
    const raw = sessionStorage.getItem(persistence.key);
    if (!raw) return restored;
    const saved: unknown = JSON.parse(raw);
    if (!isObject(saved) || saved.scope !== scope || !Array.isArray(saved.entries)) {
      discardSavedDrafts(persistence.key);
      return restored;
    }
    for (const entry of saved.entries.slice(-savedDraftLimit)) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
      const draft = persistence.restore(entry[0], entry[1]);
      if (draft !== undefined) restored.set(entry[0], draft);
    }
  } catch {
    discardSavedDrafts(persistence.key);
  }
  return restored;
}

function createSessionDraftStore<T>(activeScope: () => string | undefined, persistence: DraftPersistence<T>) {
  const [drafts, setDrafts] = createSignal(new Map<string, T>());
  let scope: string | undefined;

  function save(next: ReadonlyMap<string, T>) {
    if (!scope) return;
    if (!next.size) {
      discardSavedDrafts(persistence.key);
      return;
    }
    const entries = [...next].slice(-savedDraftLimit).map(([key, value]) => [key, persistence.serialize(value)]);
    try { sessionStorage.setItem(persistence.key, JSON.stringify({ scope, entries })); } catch {}
  }

  createEffect(on(activeScope, (nextScope) => {
    if (nextScope === scope) return;
    const earlyDrafts = scope === undefined ? drafts() : new Map<string, T>();
    scope = nextScope;
    if (!scope) {
      setDrafts(earlyDrafts);
      discardSavedDrafts(persistence.key);
      return;
    }
    const restored = new Map([...restoreDrafts(scope, persistence), ...earlyDrafts]);
    save(restored);
    setDrafts(restored);
  }));
  onCleanup(() => { scope = undefined; });

  return {
    get: (key: string) => drafts().get(key),
    set(key: string, value: T | undefined) {
      const next = new Map(drafts());
      next.delete(key);
      if (value) next.set(key, value);
      save(next);
      setDrafts(next);
    },
  };
}

function createDraftStore<T>() {
  const [drafts, setDrafts] = createSignal(new Map<string, T>());
  return {
    get: (key: string) => drafts().get(key),
    set(key: string, value: T | undefined) {
      setDrafts((current) => {
        const next = new Map(current);
        if (value !== undefined) next.set(key, value);
        else next.delete(key);
        return next;
      });
    },
  };
}

export function createWorkspaceDrafts(scope: () => string | undefined) {
  return {
    issue: {
      draft: createSessionDraftStore<IssueDraft>(scope, {
        key: issueKey,
        restore: (_key, value) => isIssueDraft(value) ? value : undefined,
        serialize: (value) => value,
      }),
      sending: createDraftStore<true>(),
    },
    implementation: createFileDraftStore(scope, "implementation", isImplementationDraft),
    review: createFileDraftStore(scope, "review", isReviewDraft),
    comment: createSessionDraftStore<CommentDraft>(scope, {
      key: itemKey,
      restore: (key, value) => key.startsWith("/workspace/") && isStoredComment(value)
        ? { kind: "draft", id: value.id, body: value.body, mentions: value.mentions } : undefined,
      serialize: ({ id, body, mentions }) => ({ id, body, mentions }),
    }),
    answer: {
      draft: createSessionDraftStore<string>(scope, {
        key: answerKey,
        restore: (_key, value) => typeof value === "string" && value.length <= 4096 ? value : undefined,
        serialize: (value) => value,
      }),
      submission: createDraftStore<AnswerSubmission>(),
    },
  };
}

export type WorkspaceDrafts = ReturnType<typeof createWorkspaceDrafts>;
