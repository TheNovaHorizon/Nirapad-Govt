import type { FeatureCollection, Geometry } from 'geojson';
import type { components } from './generated/openapi';

type ApiSchemas = components['schemas'];

export type ApiHealth = ApiSchemas['HealthResponse'];

export type ApiUser = ApiSchemas['UserResponse'];

export type Recommendation = ApiSchemas['RecommendationResponse'];

export type RecommendationReviewInput = ApiSchemas['RecommendationReviewInput'];

export type ChangeRequest = ApiSchemas['ChangeResponse'];

export type ShadowAlert = Omit<ApiSchemas['AlertResponse'], 'evidence'> & {
  evidence: Record<string, unknown>;
};

export type ReportFormat = ApiSchemas['ReportFormat'];

export type ReportRequest = Omit<ApiSchemas['ReportResponse'], 'filters'> & {
  filters: Record<string, unknown>;
};

export type UnitProperties = ApiSchemas['UnitProperties'];
export type UnitFeatureCollection = FeatureCollection<Geometry, UnitProperties>;

type RequestOptions = {
  token?: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  signal?: AbortSignal;
};

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' });
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');

  const origin = import.meta.env.VITE_NIRAPAD_API_ORIGIN ?? '';
  const response = await fetch(`${origin}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: 'same-origin',
    signal: options.signal,
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      typeof body === 'object' &&
      body !== null &&
      'message' in body &&
      typeof body.message === 'string'
        ? body.message
        : `API request failed (${response.status})`;
    throw new Error(message);
  }
  return body as T;
}

export function fetchHealth(signal?: AbortSignal): Promise<ApiHealth> {
  return request('/api/health', { signal });
}

export function fetchUnits(token: string, signal?: AbortSignal): Promise<UnitFeatureCollection> {
  return request('/api/geo/units', { token, signal });
}

export function fetchMe(token: string): Promise<ApiUser> {
  return request('/api/me', { token });
}

export function fetchRecommendations(token: string): Promise<Recommendation[]> {
  return request('/api/recommendations', { token });
}

export function fetchRecommendationReviewQueue(token: string): Promise<Recommendation[]> {
  return request('/api/recommendations/review', { token });
}

export function submitRecommendation(
  token: string,
  recommendation: Omit<Recommendation, 'id' | 'status' | 'created_at'> & { client_id: string },
): Promise<Recommendation> {
  return request('/api/recommendations', {
    token,
    method: 'POST',
    body: recommendation,
  });
}

export function submitRecommendationReview(
  token: string,
  id: string,
  review: RecommendationReviewInput,
): Promise<{ recommendation_id: string; status: string; reviewed_at: string }> {
  return request(`/api/recommendations/${encodeURIComponent(id)}/reviews`, {
    token,
    method: 'POST',
    body: review,
  });
}

export function fetchChanges(token: string): Promise<ChangeRequest[]> {
  return request('/api/changes', { token });
}

export function fetchAlerts(token: string): Promise<ShadowAlert[]> {
  return request('/api/alerts', { token });
}

export function fetchReports(token: string): Promise<ReportRequest[]> {
  return request('/api/reports', { token });
}

export async function fetchReportArtifact(token: string, id: string): Promise<Blob> {
  const origin = import.meta.env.VITE_NIRAPAD_API_ORIGIN ?? '';
  const response = await fetch(`${origin}/api/reports/${encodeURIComponent(id)}/download`, {
    headers: {
      Accept: 'text/csv, application/geo+json',
      Authorization: `Bearer ${token}`,
    },
    credentials: 'same-origin',
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    const message =
      typeof body === 'object' &&
      body !== null &&
      'message' in body &&
      typeof body.message === 'string'
        ? body.message
        : `Report download failed (${response.status})`;
    throw new Error(message);
  }
  return response.blob();
}

export function submitReport(
  token: string,
  requestKey: string,
  format: ReportFormat,
  unitId: string,
): Promise<ReportRequest> {
  return request('/api/reports', {
    token,
    method: 'POST',
    body: { request_key: requestKey, format, filters: { unit_id: unitId } },
  });
}

export function submitDecision(
  token: string,
  id: string,
  decision: 'approve' | 'reject',
  reason?: string,
): Promise<{ id: string; status: string; approval_count: number; approvals_required: number }> {
  return request(`/api/changes/${encodeURIComponent(id)}/decisions`, {
    token,
    method: 'POST',
    body: { decision, ...(reason ? { reason } : {}) },
  });
}

export function submitAlertDecision(
  token: string,
  id: string,
  decision: 'approve' | 'reject',
  reason?: string,
): Promise<{ id: string; status: string; approval_count: number; approvals_required: number }> {
  return request(`/api/alerts/${encodeURIComponent(id)}/decisions`, {
    token,
    method: 'POST',
    body: { decision, ...(reason ? { reason } : {}) },
  });
}

