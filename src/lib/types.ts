import type { ComponentStatus, MonitorStatus, Overall } from "./format";

export type Role = "owner" | "admin" | "member";

export type Me = {
  id: number;
  name: string;
  email: string;
  organizations: { slug: string; name: string; role: Role }[];
};

export type Organization = {
  slug: string;
  name: string;
  status_page_title: string | null;
  status_page_public: boolean;
  role: Role;
};

export type Monitor = {
  id: number;
  name: string;
  type: "http" | "keyword" | "tcp";
  url: string | null;
  host: string | null;
  port: number | null;
  method: string;
  keyword: string | null;
  keyword_mode: "present" | "absent" | null;
  expected_status_min: number;
  expected_status_max: number;
  interval_seconds: number;
  timeout_seconds: number;
  failure_threshold: number;
  recovery_threshold: number;
  status: MonitorStatus;
  is_paused: boolean;
  is_public: boolean;
  is_flapping: boolean;
  last_checked_at: string | null;
  last_response_ms: number | null;
  last_error: string | null;
  next_check_at: string | null;
  uptime?: { "24h": number | null; "7d": number | null; "30d": number | null };
};

export type Dashboard = {
  counts: Record<MonitorStatus, number>;
  uptime_24h: number | null;
  checks_24h: number;
  open_incidents: { id: number; title: string; impact: string; status: string; started_at: string; monitor: string | null }[];
  monitors: {
    id: number;
    name: string;
    type: string;
    status: MonitorStatus;
    is_flapping: boolean;
    last_response_ms: number | null;
    last_checked_at: string | null;
    uptime_24h: number | null;
    uptime_30d: number | null;
    avg_ms_24h: number | null;
  }[];
};

export type IncidentUpdate = { id?: number; status: string; kind?: string; message: string; created_at: string | null };

export type Incident = {
  id: number;
  title: string;
  status: "investigating" | "identified" | "monitoring" | "resolved";
  impact: "none" | "minor" | "major" | "critical";
  source: "auto" | "manual";
  is_public: boolean;
  monitor: { id: number; name: string } | null;
  started_at: string;
  resolved_at: string | null;
  duration_seconds: number;
  updates?: IncidentUpdate[];
};

export type MaintenanceWindow = {
  id: number;
  title: string;
  description: string | null;
  starts_at: string;
  ends_at: string;
  state: "scheduled" | "in_progress" | "completed";
  monitors: { id: number; name: string }[];
};

export type AlertChannel = { id: number; type: "email" | "slack"; name: string; enabled: boolean; target: string };

export type Team = {
  members: { id: number; name: string; email: string; role: Role }[];
  invitations: { id: number; email: string; role: Role; expires_at: string }[];
};

export type PublicIncident = {
  id: number;
  title: string;
  status: string;
  impact: string;
  started_at: string;
  resolved_at: string | null;
  updates: IncidentUpdate[];
};

export type StatusPage = {
  name: string;
  title: string;
  overall: Overall;
  components: {
    id: number;
    name: string;
    status: ComponentStatus;
    uptime_90d: number | null;
    days: { date: string; uptime: number | null }[];
  }[];
  active_incidents: PublicIncident[];
  recent_incidents: PublicIncident[];
  maintenance: { title: string; description: string | null; starts_at: string; ends_at: string; in_progress: boolean }[];
  generated_at: string;
};
