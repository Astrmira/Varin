import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { switchRuntimeEndpoint } from '@varin/application-client'
import type { GitHubPullRequestStatus, RuntimeAPIs } from "@varin/application-client"
import { getGitHubPrStatusKey, useGitHubPrStatusStore } from './useGitHubPrStatusStore'

const switchHost = (name: string) => {
  switchRuntimeEndpoint({ apiBaseUrl: `https://${name}.example`, runtimeKey: name })
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const params = (github: RuntimeAPIs["github"], branch = "main") => ({
  directory: "/repo",
  branch,
  remoteName: "origin",
  canShow: true,
  github,
  githubAuthChecked: true,
  githubConnected: true,
})

describe("GitHub PR status cache ownership", () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
    switchHost('runtime-a')
  })

  afterEach(() => vi.unstubAllGlobals())

  test("keys colliding paths by runtime and requested remote", () => {
    const originA = getGitHubPrStatusKey("/repo", "main", "origin")
    const upstreamA = getGitHubPrStatusKey("/repo", "main", "upstream")
    switchHost('runtime-b')
    const originB = getGitHubPrStatusKey("/repo", "main", "origin")

    expect(new Set([originA, upstreamA, originB]).size).toBe(3)
  })

  test("rejects a response after params change", async () => {
    const request = deferred<GitHubPullRequestStatus>()
    const github = { prStatus: () => request.promise } as unknown as RuntimeAPIs["github"]
    const key = getGitHubPrStatusKey("/repo", "main", "origin")
    useGitHubPrStatusStore.getState().ensureEntry(key)
    useGitHubPrStatusStore.getState().setParams(key, params(github))
    const loading = useGitHubPrStatusStore.getState().refresh(key, { force: true })

    useGitHubPrStatusStore.getState().setParams(key, params(github, "next"))
    request.resolve({ connected: true, pr: null })
    await loading

    expect(useGitHubPrStatusStore.getState().entries[key]?.status).toBe(null)
    expect(useGitHubPrStatusStore.getState().entries[key]?.isLoading).toBe(false)
  })

  test("retires outstanding PR reads and lets the next Host fetch the same path", async () => {
    const request = deferred<GitHubPullRequestStatus>()
    const oldRead = vi.fn(() => request.promise)
    const oldGitHub = { prStatus: oldRead } as unknown as RuntimeAPIs['github']
    const newRead = vi.fn(async () => ({ connected: true, fetchedAt: 2000 }))
    const newGitHub = { prStatus: newRead } as unknown as RuntimeAPIs['github']
    const store = useGitHubPrStatusStore.getState()
    const oldKeys = ['main', 'second', 'queued'].map(branch => {
      const key = getGitHubPrStatusKey('/repo', branch, 'origin')
      store.setParams(key, params(oldGitHub, branch))
      return key
    })
    const pending = oldKeys.map(key => store.refresh(key, { force: true }))
    await Promise.resolve()
    expect(oldRead).toHaveBeenCalledTimes(2)

    switchHost('runtime-b')
    const newKey = getGitHubPrStatusKey('/repo', 'main', 'origin')
    const currentStore = useGitHubPrStatusStore.getState()
    store.setParams(newKey, params(oldGitHub))
    expect(currentStore.entries[newKey]).toBeUndefined()
    currentStore.setParams(newKey, params(newGitHub))
    const next = currentStore.refresh(newKey, { force: true })
    try {
      await Promise.resolve()
      expect(newRead).toHaveBeenCalledTimes(1)
    } finally {
      request.resolve({ connected: true, fetchedAt: 1000 })
      await Promise.all([...pending, next])
    }

    const current = useGitHubPrStatusStore.getState()
    expect(oldRead).toHaveBeenCalledTimes(2)
    expect(current.entries[oldKeys[0]]).toBeUndefined()
    expect(current.entries[newKey]?.status?.fetchedAt).toBe(2000)
    expect(current.activeRequestCount).toBe(0)
  })

  test("throttles repeated non-forced refreshes after a failure", async () => {
    let requestCount = 0
    const github = {
      prStatus: async () => {
        requestCount += 1
        throw new Error("GitHub rate limited")
      },
    } as unknown as RuntimeAPIs["github"]
    const key = getGitHubPrStatusKey("/repo", "main", "origin")
    useGitHubPrStatusStore.getState().ensureEntry(key)
    useGitHubPrStatusStore.getState().setParams(key, params(github))

    await useGitHubPrStatusStore.getState().refresh(key)
    await useGitHubPrStatusStore.getState().refresh(key)

    expect(requestCount).toBe(1)
    expect(useGitHubPrStatusStore.getState().entries[key]?.error).toBe("GitHub rate limited")
  })

  test("uses the visible Checks tab for live check refreshes and stops on Host retirement", async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout }))
    vi.stubGlobal('document', { visibilityState: 'visible' })
    const status: GitHubPullRequestStatus = {
      connected: true,
      pr: { number: 1, title: 'Example', url: '', state: 'open', draft: false, base: 'main', head: 'topic' },
      checks: { state: 'pending', total: 1, success: 0, failure: 0, pending: 1 },
    }
    const readStatus = vi.fn(async () => status)
    const readDetails = vi.fn()
    const github = { prStatus: readStatus } as unknown as RuntimeAPIs['github']
    const key = getGitHubPrStatusKey('/repo', 'topic', 'origin')
    const store = useGitHubPrStatusStore.getState()
    store.setParams(key, params(github, 'topic'))
    const stop = store.watchChecks(key, readDetails)
    try {
      await vi.advanceTimersByTimeAsync(60_000)
      expect(readStatus).toHaveBeenCalledTimes(1)
      expect(readDetails).toHaveBeenCalledTimes(1)

      switchHost('runtime-b')
      await vi.advanceTimersByTimeAsync(120_000)
      expect(readStatus).toHaveBeenCalledTimes(1)
      expect(readDetails).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  test("does not throttle replacement params when a queued request becomes stale", async () => {
    const first = deferred<GitHubPullRequestStatus>()
    const second = deferred<GitHubPullRequestStatus>()
    let staleRequestCount = 0
    let replacementRequestCount = 0
    const firstGitHub = { prStatus: () => first.promise } as unknown as RuntimeAPIs["github"]
    const secondGitHub = { prStatus: () => second.promise } as unknown as RuntimeAPIs["github"]
    const staleGitHub = {
      prStatus: async () => {
        staleRequestCount += 1
        return { connected: true, pr: null }
      },
    } as unknown as RuntimeAPIs["github"]
    const replacementGitHub = {
      prStatus: async () => {
        replacementRequestCount += 1
        return { connected: true, pr: null }
      },
    } as unknown as RuntimeAPIs["github"]
    const firstKey = getGitHubPrStatusKey("/repo", "first", "origin")
    const secondKey = getGitHubPrStatusKey("/repo", "second", "origin")
    const queuedKey = getGitHubPrStatusKey("/repo", "queued", "origin")

    for (const [key, github, branch] of [
      [firstKey, firstGitHub, "first"],
      [secondKey, secondGitHub, "second"],
      [queuedKey, staleGitHub, "queued"],
    ] as const) {
      useGitHubPrStatusStore.getState().ensureEntry(key)
      useGitHubPrStatusStore.getState().setParams(key, params(github, branch))
    }

    const firstRefresh = useGitHubPrStatusStore.getState().refresh(firstKey, { force: true })
    const secondRefresh = useGitHubPrStatusStore.getState().refresh(secondKey, { force: true })
    const staleRefresh = useGitHubPrStatusStore.getState().refresh(queuedKey, { force: true })
    await Promise.resolve()
    useGitHubPrStatusStore.getState().setParams(queuedKey, params(replacementGitHub, "queued"))
    first.resolve({ connected: true, pr: null })
    second.resolve({ connected: true, pr: null })
    await Promise.all([firstRefresh, secondRefresh, staleRefresh])

    await useGitHubPrStatusStore.getState().refresh(queuedKey)

    expect(staleRequestCount).toBe(0)
    expect(replacementRequestCount).toBe(1)
  })

  test("rejects a server-cached response older than the held status", async () => {
    const newer: GitHubPullRequestStatus = {
      connected: true,
      fetchedAt: 2_000,
      pr: { number: 7, title: "t", url: "u", state: "open", draft: false, base: "main", head: "f" },
      checks: { state: "pending", total: 3, success: 2, failure: 0, pending: 1 },
    }
    const older: GitHubPullRequestStatus = {
      ...newer,
      fetchedAt: 1_000,
      checks: { state: "success", total: 3, success: 3, failure: 0, pending: 0 },
    }

    const responses = [newer, older]
    const github = { prStatus: async () => responses.shift()! } as unknown as RuntimeAPIs["github"]
    const key = getGitHubPrStatusKey("/repo", "main", "origin")
    useGitHubPrStatusStore.getState().ensureEntry(key)
    useGitHubPrStatusStore.getState().setParams(key, params(github))

    await useGitHubPrStatusStore.getState().refresh(key, { force: true })
    expect(useGitHubPrStatusStore.getState().entries[key]?.status?.checks?.pending).toBe(1)

    await useGitHubPrStatusStore.getState().refresh(key, { force: true })
    const held = useGitHubPrStatusStore.getState().entries[key]?.status
    expect(held?.fetchedAt).toBe(2_000)
    expect(held?.checks?.pending).toBe(1)
    expect(useGitHubPrStatusStore.getState().entries[key]?.isLoading).toBe(false)
  })
})
