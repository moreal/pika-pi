ALTER TABLE pika_projects ADD COLUMN budget_nano_usd bigint CHECK (budget_nano_usd >= 0);

CREATE TABLE pika_model_rates (
    provider text NOT NULL,
    model text NOT NULL,
    version text NOT NULL,
    rates jsonb NOT NULL,
    PRIMARY KEY (provider, model, version)
);

CREATE TABLE pika_model_requests (
    project text NOT NULL REFERENCES pika_projects(id),
    id text NOT NULL,
    run text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    version text NOT NULL,
    estimate jsonb NOT NULL,
    reserved_nano_usd bigint NOT NULL CHECK (reserved_nano_usd >= 0),
    reported boolean NOT NULL DEFAULT false,
    usage jsonb,
    cost_nano_usd bigint CHECK (cost_nano_usd >= 0),
    PRIMARY KEY (project, id),
    FOREIGN KEY (provider, model, version) REFERENCES pika_model_rates(provider, model, version),
    CHECK ((usage IS NULL) = (cost_nano_usd IS NULL)),
    CHECK (usage IS NULL OR reported)
);

CREATE INDEX pika_model_requests_run ON pika_model_requests(project, run);
