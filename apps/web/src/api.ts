export interface User {
  id: string;
  email: string;
  display_name: string | null;
}
export interface Workspace {
  id: string;
  name: string;
  slug: string;
  role: string;
}
export interface Me {
  user: User;
  workspaces: Workspace[];
  csrf_token: string;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Kept in memory only; /auth/me returns it again after a page reload.
let csrfToken = "";

async function request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["x-csrf-token"] = csrfToken;

  const res = await fetch(`/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  if (res.status === 204) return null;

  const json = (await res.json().catch(() => null)) as { data?: unknown; error?: { message?: string } } | null;
  if (!res.ok) throw new ApiError(res.status, json?.error?.message ?? `Request failed (${res.status})`);
  return json?.data;
}

export async function getMe(): Promise<Me> {
  const me = (await request("GET", "/auth/me")) as Me;
  csrfToken = me.csrf_token;
  return me;
}

export async function login(email: string, password: string): Promise<void> {
  await request("POST", "/auth/login", { email, password });
}

export async function register(email: string, password: string, displayName: string): Promise<void> {
  await request("POST", "/auth/register", {
    email,
    password,
    ...(displayName ? { display_name: displayName } : {}),
  });
}

export async function logout(): Promise<void> {
  await request("POST", "/auth/logout");
  csrfToken = "";
}

export async function createWorkspace(name: string, slug: string): Promise<void> {
  await request("POST", "/tenants", { name, slug });
}

export interface EventRow {
  id: string;
  event_type: string;
  status: string;
  attempt_count: number;
  last_error_class: string | null;
  received_at: string;
}
export interface EventPage {
  data: EventRow[];
  meta: { next_cursor: string | null };
}

export async function listEvents(workspaceId: string, status: string, cursor: string | null): Promise<EventPage> {
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (cursor) query.set("cursor", cursor);
  const res = await fetch(`/api/v1/tenants/${workspaceId}/events?${query.toString()}`);
  const json = (await res.json().catch(() => null)) as (EventPage & { error?: { message?: string } }) | null;
  if (!res.ok || !json) throw new ApiError(res.status, json?.error?.message ?? `Request failed (${res.status})`);
  return json;
}

export interface Source {
  id: string;
  name: string;
  destination_url: string;
  status: string;
}
export interface NewSource extends Source {
  signing_secret: string;
}

export async function listSources(workspaceId: string): Promise<Source[]> {
  return (await request("GET", `/tenants/${workspaceId}/sources`)) as Source[];
}

export async function createSource(workspaceId: string, name: string, destinationUrl: string): Promise<NewSource> {
  return (await request("POST", `/tenants/${workspaceId}/sources`, { name, destination_url: destinationUrl })) as NewSource;
}

export interface EventDetailData {
  id: string;
  status: string;
  source_name: string | null;
  destination_host: string | null;
  payload: unknown;
}
export interface Attempt {
  id: string;
  attempt_no: number;
  trigger: string;
  outcome: string | null;
  http_status: number | null;
  latency_ms: number | null;
  error_class: string | null;
}

export async function getEvent(workspaceId: string, eventId: string): Promise<EventDetailData> {
  return (await request("GET", `/tenants/${workspaceId}/events/${eventId}`)) as EventDetailData;
}

export async function getAttempts(workspaceId: string, eventId: string): Promise<Attempt[]> {
  return (await request("GET", `/tenants/${workspaceId}/events/${eventId}/attempts`)) as Attempt[];
}

export async function replayEvent(workspaceId: string, eventId: string, confirmDelivered: boolean): Promise<void> {
  await request("POST", `/tenants/${workspaceId}/events/${eventId}/replay`, { confirm_delivered: confirmDelivered });
}

export async function setSourceStatus(workspaceId: string, sourceId: string, status: "active" | "paused"): Promise<void> {
  await request("PATCH", `/tenants/${workspaceId}/sources/${sourceId}`, { status });
}

export async function deleteSource(workspaceId: string, sourceId: string): Promise<void> {
  await request("DELETE", `/tenants/${workspaceId}/sources/${sourceId}`);
}

export async function rotateSecret(workspaceId: string, sourceId: string): Promise<string> {
  const data = await request("POST", `/tenants/${workspaceId}/sources/${sourceId}/secrets/rotate`, { overlap_hours: 24 });
  return (data as { signing_secret: string }).signing_secret;
}

export interface Stats {
  by_status: Record<string, number>;
  pending: number;
  dead: number;
}

export async function getStats(workspaceId: string, range: string): Promise<Stats> {
  return (await request("GET", `/tenants/${workspaceId}/events/stats?window=${range}`)) as Stats;
}

export interface Member {
  user_id: string;
  email: string;
  display_name: string | null;
  role: string;
}

export async function listMembers(workspaceId: string): Promise<Member[]> {
  return (await request("GET", `/tenants/${workspaceId}/members`)) as Member[];
}

export async function addMember(workspaceId: string, email: string, role: string): Promise<void> {
  await request("POST", `/tenants/${workspaceId}/members`, { email, role });
}

export async function changeMemberRole(workspaceId: string, userId: string, role: string): Promise<void> {
  await request("PATCH", `/tenants/${workspaceId}/members/${userId}`, { role });
}

export async function removeMember(workspaceId: string, userId: string): Promise<void> {
  await request("DELETE", `/tenants/${workspaceId}/members/${userId}`);
}

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  role: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}
export interface NewApiKey {
  id: string;
  name: string;
  role: string;
  prefix: string;
  api_key: string;
}

export async function listApiKeys(workspaceId: string): Promise<ApiKeyRow[]> {
  return (await request("GET", `/tenants/${workspaceId}/api-keys`)) as ApiKeyRow[];
}

export async function createApiKey(workspaceId: string, name: string, role: string): Promise<NewApiKey> {
  return (await request("POST", `/tenants/${workspaceId}/api-keys`, { name, role })) as NewApiKey;
}

export async function revokeApiKey(workspaceId: string, keyId: string): Promise<void> {
  await request("DELETE", `/tenants/${workspaceId}/api-keys/${keyId}`);
}
