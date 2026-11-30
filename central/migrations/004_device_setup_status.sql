CREATE TABLE pika_device_setup_status (
    device text PRIMARY KEY REFERENCES pika_device_registry(id) ON DELETE CASCADE,
    runtime_mode text CHECK (runtime_mode IN ('enrollment_only', 'workers')),
    runtime_reported_at timestamptz,
    provider_outcome text CHECK (provider_outcome IN ('passed', 'failed')),
    provider_checked_at timestamptz,
    CHECK ((runtime_mode IS NULL) = (runtime_reported_at IS NULL)),
    CHECK ((provider_outcome IS NULL) = (provider_checked_at IS NULL))
);
