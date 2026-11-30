ALTER TABLE pika_device_registry
ADD COLUMN grant_version integer NOT NULL DEFAULT 1 CHECK (grant_version > 0);
