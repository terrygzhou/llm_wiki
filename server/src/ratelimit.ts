// ADR-003 §1.5: 120 req/s window; in-flight caps 64 requests / 8 chat streams /
// 4 page-embeds.
export class RateLimiter {
  private hits: number[] = []
  constructor(private readonly max: number, private readonly windowMs = 1000) {}
  allow(now = Date.now()): boolean {
    const cutoff = now - this.windowMs
    this.hits = this.hits.filter((t) => t >= cutoff)
    if (this.hits.length >= this.max) return false
    this.hits.push(now)
    return true
  }
}

export class InFlight {
  private count = 0
  constructor(private readonly max: number) {}
  acquire(): boolean {
    if (this.count >= this.max) return false
    this.count++
    return true
  }
  release(): void {
    this.count = Math.max(0, this.count - 1)
  }
  get active(): number {
    return this.count
  }
}
