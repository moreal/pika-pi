ALTER TABLE pika_device_setup_status ADD COLUMN provider_reason text
    CHECK (provider_reason IS NULL OR provider_outcome IS NOT DISTINCT FROM 'failed');
