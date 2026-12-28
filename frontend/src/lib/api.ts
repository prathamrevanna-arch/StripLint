import type {
  AuditRequest,
  AuditResponse,
  BudgetRequest,
  BudgetResponse,
  DesignSnapshot,
  ExtractRequest,
  ExtractResponse,
  FixtureKey,
  HealthResponse,
  OptimizeRequest,
  OptimizeResponse,
  ReplayRequest,
  ReplayResponse,
  ResultBundle,
  RevisionDerivePayload,
  RevisionDeriveResponse,
  ValidateRequest,
  ValidateResponse,
  VisualTestRequest,
  VisualTestResponse,
} from '../types/contract'

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:8000'

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${API_BASE}${path}`
  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    })
  } catch {
    throw new Error(
      `StripLint API is unreachable at ${API_BASE}. Start it with: uv run fastapi dev backend/api/main.py`,
    )
  }

  if (!response.ok) {
    let detail = `Request failed with HTTP ${response.status}`
    try {
      const parsed = (await response.json()) as { detail?: string }
      if (parsed.detail) detail = parsed.detail
    } catch {
      // Keep default detail string
    }
    throw new Error(detail)
  }
  return (await response.json()) as T
}

export const striplintApi = {
  baseUrl: API_BASE,
  health: () => requestJson<HealthResponse>('/health'),
  getFixture: (name: FixtureKey) => requestJson<DesignSnapshot>(`/fixtures/${name}`),
  extract: (payload: ExtractRequest) =>
    requestJson<ExtractResponse>('/extract', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  validate: (payload: ValidateRequest) =>
    requestJson<ValidateResponse>('/validate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  audit: (payload: AuditRequest) =>
    requestJson<AuditResponse>('/audit', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  replay: (payload: ReplayRequest) =>
    requestJson<ReplayResponse>('/replay', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  optimize: (payload: OptimizeRequest) =>
    requestJson<OptimizeResponse>('/optimize', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  budget: (payload: BudgetRequest) =>
    requestJson<BudgetResponse>('/budget', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  visualTest: (payload: VisualTestRequest) =>
    requestJson<VisualTestResponse>('/visual-test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deriveRevision: (payload: RevisionDerivePayload) =>
    requestJson<RevisionDeriveResponse>('/revisions/derive', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  exportBundle: (bundle: ResultBundle) =>
    requestJson<ResultBundle>('/export', {
      method: 'POST',
      body: JSON.stringify(bundle),
    }),
}
