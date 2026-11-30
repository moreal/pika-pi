CREATE TABLE pika_device_workers (
    device text NOT NULL REFERENCES pika_device_registry(id),
    worker text NOT NULL,
    profile_capabilities jsonb NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (device, worker)
);
