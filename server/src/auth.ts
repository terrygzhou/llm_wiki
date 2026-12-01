// Token auth (ADR-003 §1.2): Authorization: Bearer → x-llm-wiki-token → ?token=
// in that precedence order, constant-time compare.
import { createHash, timingSafeEqual } from "node:crypto"

function constantTimeEq(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest()
  const hb = createHash("sha256").update(b).digest()
  return timingSafeEqual(ha, hb)
}

export interface AuthInput {
  headers: Record<string, string | string[] | undefined>
  query: string
}

export function isTokenAuthorized(token: string, input: AuthInput): boolean {
  const header = (name: string): string | undefined => {
    const value = input.headers[name]
    if (Array.isArray(value)) return value[0]
    return value
  }
  // ADR-003 §1.2 precedence: Authorization: Bearer → x-llm-wiki-token → ?token=
  const auth = header("authorization")
  if (auth && auth.startsWith("Bearer ")) {
    const presented = auth.slice("Bearer ".length).trim()
    if (constantTimeEq(presented, token)) return true
  }
  const headerToken = header("x-llm-wiki-token")
  if (headerToken && constantTimeEq(headerToken, token)) return true
  const params = new URLSearchParams(input.query)
  const queryToken = params.get("token")
  if (queryToken && constantTimeEq(queryToken, token)) return true
  return false
}

// ADR-003 §1.2: unauthenticated mode is local-loopback-only.
export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1"
}
