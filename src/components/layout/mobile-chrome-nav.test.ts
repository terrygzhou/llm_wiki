import { describe, expect, it } from "vitest"
import { isMoreView, isPrimaryTab, MORE_VIEWS, PRIMARY_TABS } from "./mobile-chrome-nav"

describe("mobile chrome nav model", () => {
  it("carries exactly 3 primary tabs + More", () => {
    expect(PRIMARY_TABS).toEqual(["chat", "wiki", "sources"])
  })

  it("More sheet holds the 6 secondary views", () => {
    expect(MORE_VIEWS).toEqual(["search", "graph", "lint", "review", "skills", "settings"])
  })

  it("primary and More views are disjoint and cover all 9 views", () => {
    const all = [...PRIMARY_TABS, ...MORE_VIEWS]
    expect(new Set(all).size).toBe(9)
    expect(all).toContain("chat")
    expect(all).toContain("settings")
  })

  it("isMoreView / isPrimaryTab classify correctly", () => {
    expect(isMoreView("search")).toBe(true)
    expect(isMoreView("settings")).toBe(true)
    expect(isMoreView("chat")).toBe(false)
    expect(isPrimaryTab("wiki")).toBe(true)
    expect(isPrimaryTab("graph")).toBe(false)
  })
})
