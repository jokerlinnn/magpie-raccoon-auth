import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  algorithmClaimResult,
  claimDailyPoints,
  nodeBinaryCandidates,
  parseAlgorithmOutput,
  setAlgorithmClaimRunner,
} from "./claim-worker.mjs"

let upstream

beforeEach(() => {
  process.env.RACCOON_MAIN_SITE_URL = "http://127.0.0.1:9"
  delete process.env.RACCOON_ALGORITHM_CLAIM
  setAlgorithmClaimRunner(null)
})

afterEach(() => {
  upstream?.stop(true)
  upstream = undefined
  delete process.env.RACCOON_MAIN_SITE_URL
  delete process.env.RACCOON_ALGORITHM_CLAIM
  setAlgorithmClaimRunner(null)
})

function claimable() {
  return { enabled: true, status: "claimable", points: 300 }
}

function fakeSettingInfo(qualification) {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/api/web/office/v3/setting_info") {
        return Response.json({ code: 0, data: { available_points: 9300, daily_point_claim: qualification } })
      }
      return Response.json({ code: 500, message: `unexpected ${path}` }, { status: 500 })
    },
  })
  const origin = `http://127.0.0.1:${upstream.port}`
  process.env.RACCOON_MAIN_SITE_URL = origin
  return origin
}

// 一个只会在 launch 时抛错的假 playwright：走到浏览器流程就抛 NO_BROWSER_TEST
function fakePlaywrightModule() {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-claim-test-"))
  const file = join(dir, "fake-playwright.mjs")
  writeFileSync(file, "export const chromium = { launch: async () => { throw new Error('NO_BROWSER_TEST') } }\n")
  return file
}

test("parseAlgorithmOutput returns the last JSON line that has an outcome", () => {
  const stdout = [
    "some diagnostic line",
    JSON.stringify({ debug: true }),
    JSON.stringify({ ok: true, outcome: "claimed", grantedPoints: 300 }),
    "",
  ].join("\n")
  expect(parseAlgorithmOutput(stdout)).toEqual({ ok: true, outcome: "claimed", grantedPoints: 300 })
  expect(parseAlgorithmOutput("")).toBeNull()
  expect(parseAlgorithmOutput("no json here")).toBeNull()
  expect(parseAlgorithmOutput('{"ok":true}')).toBeNull()
  expect(parseAlgorithmOutput('{"broken":')).toBeNull()
})

test("algorithmClaimResult keeps claimed/done/inactive and sends fallback to Playwright", () => {
  expect(algorithmClaimResult({ ok: true, outcome: "claimed", grantedPoints: 300 }))
    .toEqual({ outcome: "claimed", grantedPoints: 300 })
  expect(algorithmClaimResult({ ok: true, outcome: "done", message: "alreadyClaimed" }))
    .toEqual({ outcome: "done", message: "alreadyClaimed" })
  expect(algorithmClaimResult({ ok: true, outcome: "inactive" })).toEqual({ outcome: "inactive" })
  expect(algorithmClaimResult({ ok: false, outcome: "fallback", reason: "slider-challenge" })).toBeNull()
  expect(algorithmClaimResult(null)).toBeNull()
})

test("nodeBinaryCandidates honors RACCOON_NODE_BIN and includes PATH node", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-node-test-"))
  const custom = join(dir, "node")
  writeFileSync(custom, "#!/bin/sh\n")
  const list = nodeBinaryCandidates({ RACCOON_NODE_BIN: custom, HOME: dir })
  expect(list[0]).toBe(custom)
  expect(list).toContain("node")
  // 不存在的候选被过滤掉
  expect(nodeBinaryCandidates({ RACCOON_NODE_BIN: join(dir, "missing"), HOME: dir })[0]).toBe("node")
})

test("automatic claim tries the pure-algorithm solver first and skips Playwright", async () => {
  const origin = fakeSettingInfo(claimable())
  const calls = []
  setAlgorithmClaimRunner(async (options) => {
    calls.push(options)
    return {
      ok: true,
      outcome: "claimed",
      businessDate: "2026-12-28",
      grantedPoints: 300,
      grantedAt: "2026-12-28T18:00:00+08:00",
      expireAt: "2027-01-03T23:59:59+08:00",
      availablePoints: 9300,
    }
  })
  // playwrightModule 指向不存在的文件：真走到 Playwright 会直接抛错
  const result = await claimDailyPoints({
    access: "synthetic-token",
    origin,
    playwrightModule: "/nonexistent/playwright.mjs",
  })
  expect(result.outcome).toBe("claimed")
  expect(result.grantedPoints).toBe(300)
  expect(calls.length).toBe(1)
  expect(calls[0].access).toBe("synthetic-token")
  expect(calls[0].origin).toBe(origin)
})

test("algorithm done skips the browser too (already claimed)", async () => {
  const origin = fakeSettingInfo(claimable())
  setAlgorithmClaimRunner(async () => ({ ok: true, outcome: "done", message: "alreadyClaimed" }))
  const result = await claimDailyPoints({
    access: "synthetic-token",
    origin,
    playwrightModule: "/nonexistent/playwright.mjs",
  })
  expect(result).toEqual({ outcome: "done", message: "alreadyClaimed" })
})

test("algorithm fallback hands over to the Playwright flow", async () => {
  const origin = fakeSettingInfo(claimable())
  let calls = 0
  setAlgorithmClaimRunner(async () => {
    calls += 1
    return { ok: false, outcome: "fallback", reason: "slider-challenge" }
  })
  await expect(claimDailyPoints({
    access: "synthetic-token",
    origin,
    playwrightModule: fakePlaywrightModule(),
  })).rejects.toThrow("NO_BROWSER_TEST")
  expect(calls).toBe(1)
})

test("RACCOON_ALGORITHM_CLAIM=0 skips the solver and goes straight to Playwright", async () => {
  const origin = fakeSettingInfo(claimable())
  process.env.RACCOON_ALGORITHM_CLAIM = "0"
  let calls = 0
  setAlgorithmClaimRunner(async () => {
    calls += 1
    return { ok: true, outcome: "claimed", grantedPoints: 300 }
  })
  await expect(claimDailyPoints({
    access: "synthetic-token",
    origin,
    playwrightModule: fakePlaywrightModule(),
  })).rejects.toThrow("NO_BROWSER_TEST")
  expect(calls).toBe(0)
})
