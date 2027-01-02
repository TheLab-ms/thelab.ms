ALTER TABLE members ADD COLUMN dues_cents INTEGER CHECK (dues_cents IS NULL OR dues_cents >= 0);
ALTER TABLE members ADD COLUMN dues_interval TEXT CHECK (dues_interval IS NULL OR dues_interval IN ('month', 'year'));

DROP TRIGGER member_changed;
CREATE TRIGGER member_changed AFTER UPDATE OF
  discord_user_id, discord_username, discord_email, billing_name, billing_email,
  name_override, notes, bill_annually, discount_type, stripe_customer_id,
  stripe_subscription_id, stripe_subscription_state, non_billable, legacy_billing,
  dues_cents, dues_interval ON members
BEGIN
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'NonBillableChanged', json_object('from', OLD.non_billable, 'to', NEW.non_billable)
    WHERE OLD.non_billable IS NOT NEW.non_billable;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'LegacyBillingChanged', json_object('from', OLD.legacy_billing, 'to', NEW.legacy_billing)
    WHERE OLD.legacy_billing IS NOT NEW.legacy_billing;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'DiscordAccountChanged', json_object('from', OLD.discord_user_id, 'to', NEW.discord_user_id)
    WHERE OLD.discord_user_id IS NOT NEW.discord_user_id;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'DiscordUsernameChanged', json_object('from', OLD.discord_username, 'to', NEW.discord_username)
    WHERE OLD.discord_username IS NOT NEW.discord_username;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'DiscordEmailChanged', json_object('from', OLD.discord_email, 'to', NEW.discord_email)
    WHERE OLD.discord_email IS NOT NEW.discord_email;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'BillingNameChanged', json_object('from', OLD.billing_name, 'to', NEW.billing_name)
    WHERE OLD.billing_name IS NOT NEW.billing_name;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'BillingEmailChanged', json_object('from', OLD.billing_email, 'to', NEW.billing_email)
    WHERE OLD.billing_email IS NOT NEW.billing_email;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'NameOverrideChanged', json_object('from', OLD.name_override, 'to', NEW.name_override)
    WHERE OLD.name_override IS NOT NEW.name_override;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'NotesUpdated', '{}'
    WHERE OLD.notes IS NOT NEW.notes;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'BillingCycleChanged', json_object('from', OLD.bill_annually, 'to', NEW.bill_annually)
    WHERE OLD.bill_annually IS NOT NEW.bill_annually;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'DiscountTypeModified', json_object('from', OLD.discount_type, 'to', NEW.discount_type)
    WHERE OLD.discount_type IS NOT NEW.discount_type;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'StripeCustomerChanged', json_object('from', OLD.stripe_customer_id, 'to', NEW.stripe_customer_id)
    WHERE OLD.stripe_customer_id IS NOT NEW.stripe_customer_id;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'StripeSubscriptionChanged', json_object('from', OLD.stripe_subscription_id, 'to', NEW.stripe_subscription_id)
    WHERE OLD.stripe_subscription_id IS NOT NEW.stripe_subscription_id;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'SubscriptionStatusChanged', json_object('from', OLD.stripe_subscription_state, 'to', NEW.stripe_subscription_state)
    WHERE OLD.stripe_subscription_state IS NOT NEW.stripe_subscription_state;
  INSERT INTO member_events (member_id, event_type, details)
  SELECT NEW.member_id, 'DuesChanged',
    json_object('from_cents', OLD.dues_cents, 'from_interval', OLD.dues_interval,
      'to_cents', NEW.dues_cents, 'to_interval', NEW.dues_interval)
    WHERE OLD.dues_cents IS NOT NEW.dues_cents OR OLD.dues_interval IS NOT NEW.dues_interval;
END;
