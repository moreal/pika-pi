CREATE FUNCTION pika_workspace_notification_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM pg_notify('pika_workspace_notification_updates', OLD.account_key);
        RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' OR OLD.read_at IS DISTINCT FROM NEW.read_at THEN
        PERFORM pg_notify('pika_workspace_notification_updates', NEW.account_key);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_workspace_notification_update_after
AFTER INSERT OR UPDATE OF read_at OR DELETE ON pika_workspace_notifications
FOR EACH ROW EXECUTE FUNCTION pika_workspace_notification_update();
