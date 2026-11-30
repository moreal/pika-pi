# Bootstrap state model

Run the model checks and scenarios with Cargo. The crate has no external dependencies.

```sh
cargo test --locked --offline --manifest-path domain/Cargo.toml -- --nocapture
```

The model tests enumerate reachable states under fixed bounds. The task check uses one logical task, three successive attempts, two result values, and result submissions with both matching and mismatching task IDs. It checks that only the current attempt can commit and that a task commits at most once, including when cancellation and completion arrive in either order.

The wait check uses up to three events, four values that cover child results, answers, and deadlines, and cursor values covering valid, stale, and future positions. It compares dispatch to the earliest matching event beyond the registered cursor. It checks both event arrival orders and repeated dispatch requests.

Each operation is one atomic transition. The task model receives result candidates after scheduler confirmation. The wait model receives events after source deduplication and assumes the caller supplies its last observed cursor. SQL transactions, crash recovery, scheduler authority, event deduplication, and tool-command replay require separate service checks.
