// Fixed contract core (ADR-003 §1.1): every JSON response is
// { ok: true, ...payload } or { ok: false, error }.
export interface ApiResponse {
  status: number
  body: Record<string, unknown>
}

export function ok(payload: Record<string, unknown> = {}): ApiResponse {
  return { status: 200, body: { ok: true, ...payload } }
}

export function err(status: number, message: string): ApiResponse {
  return { status, body: { ok: false, error: message } }
}
