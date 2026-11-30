import { createResource, createSignal, For, Show } from "solid-js";
import { errorMessage } from "./api";
import { formatNanoUsd } from "./budget";
import type { CentralClient, ModelRateCursor } from "./central-api";
import { DataTable, numericColumn, textColumn } from "./data-table";

const price = (perToken: number) => formatNanoUsd(String(BigInt(perToken) * 1_000_000n));
const rateColumns = [
  textColumn("Provider"), textColumn("Model"), textColumn("Version"),
  numericColumn("Input"), numericColumn("Output"), numericColumn("Cache read"), numericColumn("Cache write"),
];

export function ModelRateCatalog(props: { client: CentralClient; revision: number }) {
  const [query, setQuery] = createSignal<{ q: string; after?: ModelRateCursor }>({ q: "" });
  const [result, { refetch }] = createResource(() => ({ ...query(), revision: props.revision }),
    async ({ q, after }) => {
      try { return { page: await props.client.modelRates({ q, after }) }; }
      catch (cause) { return { error: errorMessage(cause, "Could not load registered model rates.") }; }
    });
  return <section class="card issue-detail" aria-labelledby="registered-model-rates">
    <h2 id="registered-model-rates">Registered model rates</h2>
    <p class="muted">Rates are in USD per million tokens and apply to all projects.</p>
    <form aria-label="Search model rates" onSubmit={(event) => {
      event.preventDefault();
      const q = String(new FormData(event.currentTarget).get("query") ?? "").trim();
      setQuery({ q });
    }}>
      <label class="field">Search rates<input class="input" type="search" name="query" maxlength={200}
        placeholder="Provider, model, or rate version" /></label>
      <div><button class="review-action" type="submit">Search rates</button></div>
    </form>
    <Show when={result.loading}><p role="status">Loading model rates…</p></Show>
    <Show when={!result.loading && result()?.error}>{(error) =>
      <p class="error" role="alert">{error()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={!result.loading && result()?.page}>{(page) =>
      <Show when={page().rates.length} fallback={<p class="muted">{query().q ? "No rates match this search." : "No model rates registered."}</p>}>
        <DataTable label="Model rates in USD per million tokens" columns={rateColumns} density="high">
          <For each={page().rates}>{(rate) => <tr>
            <td class="mono wrap-path">{rate.provider}</td>
            <th scope="row" class="mono wrap-path">{rate.model}</th>
            <td class="mono wrap-path">{rate.version}</td>
            <td class="numeric">{price(rate.nanoUsdPerToken.input)}</td>
            <td class="numeric">{price(rate.nanoUsdPerToken.output)}</td>
            <td class="numeric">{price(rate.nanoUsdPerToken.cacheRead)}</td>
            <td class="numeric">{price(rate.nanoUsdPerToken.cacheWrite)}</td>
          </tr>}</For>
        </DataTable>
      </Show>
    }</Show>
    <div class="issue-list-actions">
      <Show when={query().after}><button type="button" disabled={result.loading}
        onClick={() => setQuery({ q: query().q })}>First page</button></Show>
      <Show when={!result.loading && result()?.page?.nextCursor}>{(after) =>
        <button type="button" onClick={() => setQuery({ q: query().q, after: after() })}>Next rates</button>
      }</Show>
    </div>
  </section>;
}
