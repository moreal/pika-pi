import { createEffect, createSignal, on, onCleanup } from "solid-js";

type Session = { scope: string; tab: string };
type DraftKind = "implementation" | "review";
type Row = { bucket: string; key: string; expires: number; value: unknown };
const marker = "pika-pi.file-draft-tab.v1";
const retentionMs = 8 * 60 * 60 * 1000;
let opening: Promise<IDBDatabase> | undefined;

function database() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("pika-pi-work-drafts", 1);
    request.onupgradeneeded = () => {
      const drafts = request.result.createObjectStore("drafts", { keyPath: ["bucket", "key"] });
      drafts.createIndex("bucket", "bucket");
      drafts.createIndex("expires", "expires");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Browser draft storage is busy."));
  }).catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

async function transaction(mode: IDBTransactionMode, action: (store: IDBObjectStore) => void) {
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const work = db.transaction("drafts", mode);
    work.oncomplete = () => resolve();
    work.onabort = () => reject(work.error);
    try { action(work.objectStore("drafts")); }
    catch (cause) { work.abort(); reject(cause); }
  });
}

function removeRows(store: IDBObjectStore, index: "bucket" | "expires", range: string | IDBKeyRange) {
  const request = store.index(index).openKeyCursor(range);
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor) {
      store.delete(cursor.primaryKey);
      cursor.continue();
    }
  };
}

function readSession(): Session | undefined {
  const value = sessionStorage.getItem(marker);
  if (!value) return undefined;
  const [scope, tab, extra] = value.split(":");
  return extra === undefined && /^[0-9a-f]{64}$/.test(scope) && /^[0-9a-f-]{36}$/.test(tab) ? { scope, tab } : undefined;
}

const bucketFor = ({ scope, tab }: Session, kind: DraftKind) => `${scope}:${tab}:${kind}`;

export function discardSavedFileDrafts() {
  try {
    const session = readSession();
    sessionStorage.removeItem(marker);
    if (session) void transaction("readwrite", (store) => {
      removeRows(store, "bucket", bucketFor(session, "implementation"));
      removeRows(store, "bucket", bucketFor(session, "review"));
    }).catch(() => undefined);
  } catch {}
}

function openSession(scope: string): Session {
  const saved = readSession();
  if (saved?.scope === scope) return saved;
  discardSavedFileDrafts();
  const tab = crypto.randomUUID();
  sessionStorage.setItem(marker, `${scope}:${tab}`);
  return { scope, tab };
}

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && "bucket" in value && typeof value.bucket === "string" &&
    "key" in value && typeof value.key === "string" && "expires" in value && typeof value.expires === "number" && "value" in value;
}

export function createFileDraftStore<T>(scope: () => string | undefined, kind: DraftKind, isDraft: (value: unknown) => value is T) {
  const [drafts, setDrafts] = createSignal(new Map<string, T>());
  const [loading, setLoading] = createSignal(false);
  const [warning, setWarning] = createSignal(false);
  let activeBucket: string | undefined;

  createEffect(on(scope, (value, previous) => {
    if (previous) setDrafts(new Map<string, T>());
    if (!value) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setWarning(false);
    let current = true;
    onCleanup(() => { current = false; activeBucket = undefined; });
    void (async () => {
      const bucket = bucketFor(openSession(value), kind);
      const restored = new Map<string, T>();
      const now = Date.now();
      await transaction("readwrite", (store) => {
        removeRows(store, "expires", IDBKeyRange.upperBound(now));
        const rows = store.index("bucket").getAll(bucket);
        rows.onsuccess = () => {
          for (const row of rows.result) {
            if (isRow(row) && row.expires > now && isDraft(row.value)) restored.set(row.key, row.value);
          }
        };
      });
      if (!current) return;
      activeBucket = bucket;
      setDrafts((early) => new Map([...restored, ...early]));
    })().catch(() => { if (current) setWarning(true); })
      .finally(() => { if (current) setLoading(false); });
  }));

  return {
    loading,
    warning,
    get: (key: string) => drafts().get(key),
    set(key: string, value: T | undefined) {
      const next = new Map(drafts());
      if (value === undefined) next.delete(key);
      else next.set(key, value);
      setDrafts(next);
      const bucket = activeBucket;
      if (!bucket) return;
      const canSave = value === undefined || isDraft(value);
      void transaction("readwrite", (store) => {
        if (canSave && value !== undefined) {
          store.put({ bucket, key, expires: Date.now() + retentionMs, value } satisfies Row);
        } else {
          store.delete([bucket, key]);
        }
      }).then(() => { if (activeBucket === bucket) setWarning(!canSave); })
        .catch(() => { if (activeBucket === bucket) setWarning(true); });
    },
  };
}
