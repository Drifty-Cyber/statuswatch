-- Statuswatch schema. {{schema}} is replaced by the validated DB_SCHEMA name.
-- (id, organization_id) keys let child tables prove they point at a row of the same organisation.

CREATE TABLE {{schema}}.users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(120) NOT NULL,
  email varchar(254) NOT NULL CHECK (email = lower(email)),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_unique UNIQUE (email)
);

CREATE TABLE {{schema}}.api_tokens (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES {{schema}}.users ON DELETE CASCADE,
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_tokens_user_idx ON {{schema}}.api_tokens (user_id);
CREATE INDEX api_tokens_expires_idx ON {{schema}}.api_tokens (expires_at);

CREATE TABLE {{schema}}.rate_limits (
  key char(64) PRIMARY KEY,
  hits integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX rate_limits_expires_idx ON {{schema}}.rate_limits (expires_at);

CREATE TABLE {{schema}}.organizations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(120) NOT NULL,
  slug varchar(60) NOT NULL CHECK (slug ~ '^[a-z0-9-]{1,60}$'),
  status_page_title varchar(120),
  status_page_public boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organizations_slug_unique UNIQUE (slug)
);

CREATE TABLE {{schema}}.memberships (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES {{schema}}.organizations ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES {{schema}}.users ON DELETE CASCADE,
  role varchar(16) NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX memberships_user_idx ON {{schema}}.memberships (user_id);

CREATE TABLE {{schema}}.invitations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES {{schema}}.organizations ON DELETE CASCADE,
  email varchar(254) NOT NULL,
  role varchar(16) NOT NULL CHECK (role IN ('admin', 'member')),
  token_hash char(64) NOT NULL UNIQUE,
  invited_by bigint REFERENCES {{schema}}.users ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invitations_org_idx ON {{schema}}.invitations (organization_id);

CREATE TABLE {{schema}}.monitors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES {{schema}}.organizations ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  type varchar(16) NOT NULL CHECK (type IN ('http', 'keyword', 'tcp')),
  url varchar(2048),
  host varchar(253),
  port integer CHECK (port BETWEEN 1 AND 65535),
  method varchar(8) NOT NULL DEFAULT 'GET' CHECK (method IN ('GET', 'HEAD')),
  keyword varchar(200),
  keyword_mode varchar(8) CHECK (keyword_mode IN ('present', 'absent')),
  expected_status_min smallint NOT NULL DEFAULT 200,
  expected_status_max smallint NOT NULL DEFAULT 299,
  interval_seconds smallint NOT NULL DEFAULT 60 CHECK (interval_seconds IN (30, 60)),
  timeout_seconds smallint NOT NULL DEFAULT 10 CHECK (timeout_seconds BETWEEN 1 AND 25),
  failure_threshold smallint NOT NULL DEFAULT 2 CHECK (failure_threshold BETWEEN 1 AND 10),
  recovery_threshold smallint NOT NULL DEFAULT 2 CHECK (recovery_threshold BETWEEN 1 AND 10),
  status varchar(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'up', 'down')),
  is_paused boolean NOT NULL DEFAULT false,
  is_public boolean NOT NULL DEFAULT true,
  is_flapping boolean NOT NULL DEFAULT false,
  consecutive_failures integer NOT NULL DEFAULT 0,
  consecutive_successes integer NOT NULL DEFAULT 0,
  jitter_offset_ms integer NOT NULL DEFAULT 0,
  next_check_at timestamptz,
  claimed_until timestamptz,
  -- Set when enough checks failed and a confirmation check is owed; survives a crashed function.
  confirm_due_at timestamptz,
  confirm_claimed_until timestamptz,
  last_checked_at timestamptz,
  last_response_ms integer,
  last_error varchar(255),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  CHECK (CASE WHEN type = 'tcp' THEN host IS NOT NULL AND port IS NOT NULL ELSE url IS NOT NULL END),
  CHECK (type <> 'keyword' OR keyword IS NOT NULL)
);
CREATE INDEX monitors_org_name_idx ON {{schema}}.monitors (organization_id, name);
-- The dispatcher's hot path: only active monitors, ordered by due time.
CREATE INDEX monitors_due_idx ON {{schema}}.monitors (next_check_at) WHERE is_paused = false;
CREATE INDEX monitors_confirm_idx ON {{schema}}.monitors (confirm_due_at) WHERE confirm_due_at IS NOT NULL;

CREATE TABLE {{schema}}.check_results (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id bigint NOT NULL,
  organization_id bigint NOT NULL,
  checked_at timestamptz NOT NULL,
  scheduled_for timestamptz,
  ok boolean NOT NULL,
  status_code smallint,
  response_time_ms integer,
  error varchar(255),
  is_confirmation boolean NOT NULL DEFAULT false,
  FOREIGN KEY (monitor_id, organization_id) REFERENCES {{schema}}.monitors (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX check_results_monitor_idx ON {{schema}}.check_results (monitor_id, checked_at);
CREATE INDEX check_results_checked_idx ON {{schema}}.check_results (checked_at);

CREATE TABLE {{schema}}.check_rollups (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id bigint NOT NULL,
  organization_id bigint NOT NULL,
  period varchar(4) NOT NULL CHECK (period IN ('hour', 'day')),
  bucket_start timestamptz NOT NULL,
  checks integer NOT NULL,
  failures integer NOT NULL,
  total_ms bigint NOT NULL,
  avg_ms integer NOT NULL,
  max_ms integer NOT NULL,
  UNIQUE (monitor_id, period, bucket_start),
  FOREIGN KEY (monitor_id, organization_id) REFERENCES {{schema}}.monitors (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX check_rollups_period_idx ON {{schema}}.check_rollups (period, bucket_start);

CREATE TABLE {{schema}}.state_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id bigint NOT NULL,
  organization_id bigint NOT NULL,
  from_status varchar(16) NOT NULL,
  to_status varchar(16) NOT NULL,
  changed_at timestamptz NOT NULL,
  FOREIGN KEY (monitor_id, organization_id) REFERENCES {{schema}}.monitors (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX state_changes_monitor_idx ON {{schema}}.state_changes (monitor_id, changed_at);

CREATE TABLE {{schema}}.incidents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES {{schema}}.organizations ON DELETE CASCADE,
  monitor_id bigint,
  title varchar(160) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('investigating', 'identified', 'monitoring', 'resolved')),
  impact varchar(16) NOT NULL CHECK (impact IN ('none', 'minor', 'major', 'critical')),
  source varchar(8) NOT NULL CHECK (source IN ('auto', 'manual')),
  is_public boolean NOT NULL DEFAULT true,
  started_at timestamptz NOT NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (monitor_id, organization_id) REFERENCES {{schema}}.monitors (id, organization_id) ON DELETE SET NULL (monitor_id)
);
CREATE INDEX incidents_org_idx ON {{schema}}.incidents (organization_id, started_at);
-- At most one open automatic incident per monitor, even under concurrent check results.
CREATE UNIQUE INDEX incidents_one_open_auto ON {{schema}}.incidents (monitor_id) WHERE resolved_at IS NULL AND source = 'auto';

CREATE TABLE {{schema}}.incident_updates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id bigint NOT NULL,
  organization_id bigint NOT NULL,
  status varchar(16) NOT NULL,
  kind varchar(16) NOT NULL DEFAULT 'update' CHECK (kind IN ('opened', 'update', 'resolved', 'flapping')),
  message text NOT NULL,
  created_by bigint REFERENCES {{schema}}.users ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  FOREIGN KEY (incident_id, organization_id) REFERENCES {{schema}}.incidents (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX incident_updates_incident_idx ON {{schema}}.incident_updates (incident_id, created_at);

CREATE TABLE {{schema}}.maintenance_windows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES {{schema}}.organizations ON DELETE CASCADE,
  title varchar(160) NOT NULL,
  description text,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  CHECK (ends_at > starts_at)
);
CREATE INDEX maintenance_windows_org_idx ON {{schema}}.maintenance_windows (organization_id, starts_at);

CREATE TABLE {{schema}}.maintenance_window_monitors (
  maintenance_window_id bigint NOT NULL,
  monitor_id bigint NOT NULL,
  organization_id bigint NOT NULL,
  PRIMARY KEY (maintenance_window_id, monitor_id),
  FOREIGN KEY (maintenance_window_id, organization_id) REFERENCES {{schema}}.maintenance_windows (id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (monitor_id, organization_id) REFERENCES {{schema}}.monitors (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX maintenance_window_monitors_monitor_idx ON {{schema}}.maintenance_window_monitors (monitor_id);

CREATE TABLE {{schema}}.alert_channels (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL REFERENCES {{schema}}.organizations ON DELETE CASCADE,
  type varchar(16) NOT NULL CHECK (type IN ('email', 'slack')),
  name varchar(120) NOT NULL,
  -- AES-256-GCM ciphertext (crypto.ts): webhook URLs are secrets.
  config text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);
CREATE INDEX alert_channels_org_idx ON {{schema}}.alert_channels (organization_id);

-- The outbox: rows are written in the same transaction as the incident, then sent with a lease.
CREATE TABLE {{schema}}.alert_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id bigint NOT NULL,
  alert_channel_id bigint NOT NULL,
  incident_id bigint NOT NULL,
  event varchar(16) NOT NULL CHECK (event IN ('opened', 'resolved', 'flapping')),
  status varchar(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts smallint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  claimed_until timestamptz,
  last_error varchar(255),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (alert_channel_id, incident_id, event),
  FOREIGN KEY (alert_channel_id, organization_id) REFERENCES {{schema}}.alert_channels (id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (incident_id, organization_id) REFERENCES {{schema}}.incidents (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX alert_deliveries_due_idx ON {{schema}}.alert_deliveries (next_attempt_at) WHERE status = 'pending';

-- A row can never move to another organisation, whatever the application does.
CREATE FUNCTION {{schema}}.forbid_organization_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    RAISE EXCEPTION 'A record cannot be moved to another organisation.' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['memberships', 'invitations', 'monitors', 'check_results', 'check_rollups', 'state_changes', 'incidents',
    'incident_updates', 'maintenance_windows', 'maintenance_window_monitors', 'alert_channels', 'alert_deliveries']
  LOOP
    EXECUTE format('CREATE TRIGGER forbid_organization_change BEFORE UPDATE OF organization_id ON {{schema}}.%I '
      'FOR EACH ROW EXECUTE FUNCTION {{schema}}.forbid_organization_change()', t);
  END LOOP;
END $$;

-- Lets the database's cron skip the HTTP call when there is nothing to do (ADR 0009).
CREATE FUNCTION {{schema}}.tick_needed() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM {{schema}}.monitors WHERE is_paused = false AND next_check_at <= now())
      OR EXISTS (SELECT 1 FROM {{schema}}.monitors WHERE confirm_due_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM {{schema}}.alert_deliveries WHERE status = 'pending' AND next_attempt_at <= now());
$$;
