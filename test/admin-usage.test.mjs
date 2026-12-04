import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import test from "node:test"
import { Sub2apiPlugin, Sub2apiSite1, Sub2apiSite2 } from "../index.mjs"

const base = "https://sub2api.example/prefix"
const path = "/api/v1/admin/openai/accounts/42/quota"
const scopedKey = "adm_sc_" + "a".repeat(24) + "_" + "b".repeat(64)
const target = { accountId: 42, apiKey: scopedKey }
const account = { type: "api", key: "sk-ordinary", accountId: "My API account" }
const response = (data) => Response.json({ code: 0, data })
const makeSite = (adminUsage = target, site = {}, options = {}) => Sub2apiSite1({}, {
  ...options, sites: [{ id: "work", url: base, adminUsage, ...site }],
})
const read = (plugin, auth = account) => plugin.auth.usage(async () => auth)

test("site quota uses the scoped key while model requests keep the ordinary key", async (context) => {
  const calls = []
  let status = 401
  const server = createServer((req, res) => {
    calls.push({ path: req.url, method: req.method, headers: req.headers })
    res.setHeader("content-type", "application/json")
    if (req.url === "/prefix" + path) {
      res.writeHead(status, status === 302 ? { location: "/redirect-target" } : {}).end(JSON.stringify({ code: 0, data: { credits: { balance: "0" } } }))
    } else if (req.url === "/prefix/v1/models") {
      res.end('{"data":[{"id":"gpt-test"}]}')
    } else if (req.url === "/prefix/backend-api/codex/models") {
      res.end('{"models":[{"slug":"gpt-test","supported_reasoning_levels":["high"]}]}')
    } else if (req.url === "/prefix/v1/responses") {
      res.end('{"ok":true}')
    } else {
      res.writeHead(404).end("{}")
    }
  })
  server.listen(0, "127.0.0.1")
  try { await once(server, "listening") } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error
    return context.skip("Cannot listen on a local TCP port")
  }
  context.after(() => { server.closeAllConnections(); server.close() })
  const url = "http://127.0.0.1:" + server.address().port + "/prefix"
  const plugin = await makeSite({ ...target, label: "  My project  " }, {
    url: url + "/v1/", headers: { "x-work": "site" },
  }, { headers: { "x-global": "global" } })
  const auth = { ...account, metadata: { baseURL: "https://unused.invalid", headers: { "x-local": "local" }, adminUsage: { accountId: 90, apiKey: "other" } } }
  assert.match((await read(plugin, null)).error, /未登录/)
  assert.equal(calls.length, 0)
  const models = await plugin.provider.models({}, { auth })
  assert.deepEqual(Object.keys(models["gpt-test"].variants), ["high"])
  const loader = await plugin.auth.loader(async () => auth)
  assert.equal(loader.apiKey, auth.key)
  for (const code of [302, 401, 200]) {
    status = code
    const result = await read(plugin, auth)
    assert.equal(result.user, account.accountId)
    assert.equal(result.plan, "Codex · My project")
    assert.equal(result.signIn, "kept")
    if (code === 302) assert.ok(result.error)
    else if (code === 401) assert.match(result.error, /HTTP 401/)
    else assert.deepEqual(result.windows, [{ name: "Credits", balance: 0, unit: "credits", aside: true }])
    const reply = await loader.fetch(url + "/v1/responses", { method: "POST", body: '{"model":"gpt-test"}' })
    assert.deepEqual(await reply.json(), { ok: true })
  }
  const quota = calls.filter((call) => call.path === "/prefix" + path)
  assert.equal(quota.length, 3)
  assert.ok(!calls.some((call) => call.path === "/redirect-target"))
  for (const { method, headers } of quota) {
    assert.equal(method, "GET")
    assert.equal(headers.accept, "application/json")
    assert.equal(headers["x-api-key"], scopedKey)
    for (const name of ["authorization", "x-work", "x-global", "x-local"]) assert.equal(headers[name], undefined)
  }
  assert.ok(!calls.some((call) => call.path.endsWith("/v1/usage")))
  for (const call of calls.filter((entry) => !quota.includes(entry))) {
    assert.equal(call.headers["x-api-key"], undefined)
    if (!call.path.endsWith("/models") && !call.path.endsWith("/responses")) continue
    assert.equal(call.headers.authorization, "Bearer " + auth.key)
    for (const name of ["x-work", "x-global", "x-local"]) assert.ok(call.headers[name])
  }
})

test("quota projects only Codex windows, spendable credits and valid reset-card expirations", async (context) => {
  const data = {
    fetched_at: 1700000000, email: "private", plan_type: "private",
    rate_limit: {
      primary_window: { used_percent: 125.5, limit_window_seconds: 604800, reset_at: 1700000999, reset_after_seconds: 10 },
      secondary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 60 },
    },
    additional_rate_limits: [{ limit_name: "private", rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000 } } }],
    rate_limit_reset_credits: { available_count: 4, credits: [
      { expires_at: "2030-05-17T12:30:00+03:00", token: "private" },
      { expires_at: "2029-02-29T12:30:00Z" }, {}, { expires_at: "2030-05-15T10:00:00Z" },
    ] },
    credits: { balance: "12.50" },
  }
  context.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(input, base + path)
    assert.equal(init.redirect, "error")
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { accept: "application/json", "x-api-key": scopedKey })
    return response(data)
  })
  const result = await read(await makeSite())
  assert.equal(result.plan, "Codex · #42")
  assert.deepEqual(result.windows, [
    { name: "5 hours", span: 18000, used: 0, resetsAt: "2023-11-14T22:14:20.000Z", aside: true },
    { name: "7 days", span: 604800, used: 125.5, resetsAt: "2023-11-14T22:29:59.000Z", aside: true },
    { name: "Credits", balance: 12.5, unit: "credits", aside: true },
  ])
  assert.deepEqual(result.resets, { count: 4, until: "2030-05-15T10:00:00.000Z",
    each: [{ until: "2030-05-15T10:00:00.000Z" }, { until: "2030-05-17T09:30:00.000Z" }] })
  assert.ok(!JSON.stringify(result).includes("private"))
})

test("quota shows unlimited credits and known reset counts without inventing readings", async (context) => {
  let body
  context.mock.method(globalThis, "fetch", async () => response(body))
  const plugin = await makeSite(target, {}, { query: { usageTtlMs: 0 } })
  body = { rate_limit: { primary_window: { limit_window_seconds: 18000 }, secondary_window: { used_percent: -1, limit_window_seconds: 604800 } }, credits: { unlimited: true, balance: "3" } }
  assert.deepEqual((await read(plugin)).windows, [{ name: "Credits", display: "Unlimited", aside: true }])
  for (const balance of [null, "", " ", "-1", "0xff", 30, "Infinity"]) {
    body = { credits: { balance }, rate_limit_reset_credits: { available_count: 1, credits: [{}] } }
    const result = await read(plugin)
    assert.deepEqual(result.resets, { count: 1 })
    assert.equal(result.windows.length, 1)
    assert.ok(result.windows[0].display)
    assert.equal(result.windows[0].used, undefined)
    assert.equal(result.windows[0].balance, undefined)
  }
  body = { rate_limit: { primary_window: { used_percent: "15", limit_window_seconds: 18000 }, secondary_window: { used_percent: 15, limit_window_seconds: 1 } }, credits: {}, rate_limit_reset_credits: { available_count: -1 } }
  assert.ok((await read(plugin)).error)
})

test("invalid quota configuration leaves the ordinary API key usable", async (context) => {
  const calls = []
  context.mock.method(globalThis, "fetch", async (input, init) => {
    calls.push({ input, headers: new Headers(init.headers) })
    return response({ credits: { balance: "1" } })
  })
  const keyEnv = "SUB2API_TEST_QUOTA_KEY"
  const previous = process.env[keyEnv]
  context.after(() => {
    if (previous === undefined) delete process.env[keyEnv]
    else process.env[keyEnv] = previous
  })
  delete process.env[keyEnv]
  for (const config of [null, [], {}, { ...target, url: "https://private.example" },
    ...[0, "42", 1.5, Number.MAX_SAFE_INTEGER + 1].map((accountId) => ({ ...target, accountId })),
    ...["", "admin-private", "sk-private", "adm_sc_private\n", "adm_sc_private:extra"].map((apiKey) => ({ ...target, apiKey })),
    ...["  ", 42, "a".repeat(81), "x\ny"].map((label) => ({ ...target, label })),
    { ...target, apiKeyEnv: keyEnv }, { accountId: 42, apiKeyEnv: "private-value" }, { accountId: 42, apiKeyEnv: keyEnv }]) {
    const plugin = await makeSite(config)
    const result = await read(plugin)
    assert.equal(result.signIn, "kept")
    assert.equal(result.user, account.accountId)
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /private|adm_sc_|SUB2API_TEST_QUOTA_KEY/)
    assert.equal((await plugin.auth.loader(async () => account)).apiKey, account.key)
  }
  process.env[keyEnv] = "admin-private"
  assert.ok((await read(await makeSite({ accountId: 42, apiKeyEnv: keyEnv }))).error)
  assert.equal(calls.length, 0)
  process.env[keyEnv] = scopedKey
  const result = await read(await makeSite({ accountId: 42, apiKeyEnv: keyEnv }))
  assert.equal(result.windows[0].balance, 1)
  assert.equal(calls[0].headers.get("x-api-key"), scopedKey)
})

test("quota failures keep the ordinary sign-in and report the scoped error", async (context) => {
  const secretText = "private-in-response"
  const logs = []
  context.mock.method(console, "error", (...args) => logs.push(args))
  const replies = [401, 403, 404, 429, 503].map((status) => new Response(secretText, { status }))
  replies.push(Response.json({ code: 37, message: secretText, data: { credits: { balance: "5" } } }),
    new Response(secretText), response({}), new Response("x".repeat(600)))
  const paths = []
  context.mock.method(globalThis, "fetch", async (input) => {
    paths.push(input)
    return replies.shift() ?? response({ credits: { balance: "5" } })
  })
  const plugin = await makeSite(target, { query: { maxResponseBytes: 512 } }, { diagnostics: true })
  for (const status of [401, 403, 404, 429, 503, null, null, null, null]) {
    const result = await read(plugin)
    assert.ok(result.error)
    assert.equal(result.signIn, "kept")
    if (status) assert.match(result.error, new RegExp("HTTP " + status))
    assert.doesNotMatch(JSON.stringify(result), /private-in-response|adm_sc_|sk-ordinary|https:/)
  }
  assert.equal((await read(plugin)).windows[0].balance, 5)
  assert.deepEqual(paths, Array(10).fill(base + path))
  assert.doesNotMatch(JSON.stringify(logs), /private-in-response|adm_sc_|sk-ordinary|https:|My API account/)
})

test("site requests coalesce across ordinary accounts, keep fixed reset times and respect site TTL", async (context) => {
  let now = 1710000000000
  context.mock.method(Date, "now", () => now)
  const calls = []
  context.mock.method(globalThis, "fetch", async (input, init) => {
    calls.push([input, new Headers(init.headers).get("x-api-key")])
    if (String(input).endsWith("/v1/usage")) return Response.json({ balance: 9 })
    return response({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_after_seconds: 30 } } })
  })
  const options = { query: { usageTtlMs: 0 }, sites: [
    { id: "work", url: base, adminUsage: target, query: { usageTtlMs: 5000 } },
    { id: "two", url: base, adminUsage: { accountId: 44, apiKey: scopedKey + "a" } },
  ] }
  const plugin = await Sub2apiSite1({}, options)
  const other = { type: "api", key: "sk-b", metadata: { name: "Second", query: { usageTtlMs: 0 } } }
  const [first, second] = await Promise.all([read(plugin), read(plugin, other)])
  assert.equal(first.user, account.accountId)
  assert.equal(second.user, "Second")
  assert.equal(first.windows[0].resetsAt, "2024-03-09T16:00:30.000Z")
  assert.deepEqual(first.windows, second.windows)
  now += 1000
  assert.deepEqual((await read(plugin, other)).windows, first.windows)
  assert.equal(calls.length, 1)
  now += 5000
  assert.equal((await read(plugin)).windows[0].resetsAt, "2024-03-09T16:00:36.000Z")
  await read(await Sub2apiSite2({}, options))
  const pooled = await Sub2apiPlugin({}, options)
  assert.equal((await read(pooled, { ...account, metadata: { baseURL: base, adminUsage: target } })).balance, "$9.00")
  assert.deepEqual(calls, [[base + path, scopedKey], [base + path, scopedKey],
    [base + path.replace("/42/", "/44/"), scopedKey + "a"], [base + "/v1/usage", null]])
})

test("an admin success cannot clear the ordinary key's model 401", async (context) => {
  context.mock.method(globalThis, "fetch", async (input, init) => {
    if (init.credentials === "omit") return new Response(null, { status: 404 })
    if (String(input).endsWith(path)) return response({ credits: { balance: "1" } })
    return new Response(null, { status: 401 })
  })
  const plugin = await makeSite()
  const loader = await plugin.auth.loader(async () => account)
  await assert.rejects(plugin.provider.models({}, { auth: account }), /HTTP 401/)
  assert.equal((await read(plugin)).signIn, "kept")
  await assert.rejects(loader.fetch(base + "/v1/responses", { method: "POST", body: "{}" }), /HTTP 401/)
})

test("quota body read failures are redacted even for a failing custom fetch stream", async (context) => {
  const logs = []
  context.mock.method(console, "error", (...args) => logs.push(args))
  context.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(ctrl) { ctrl.error(Object.assign(new Error(scopedKey), { kind: "json" })) },
  })))
  const result = await read(await makeSite(target, {}, { diagnostics: true }))
  assert.equal(result.signIn, "kept")
  assert.ok(result.error)
  assert.ok(!JSON.stringify([result, logs]).includes(scopedKey))
})

test("a site address ending in an empty query or fragment never receives the scoped key", async (context) => {
  const calls = []
  context.mock.method(globalThis, "fetch", async (input) => {
    calls.push(String(input))
    return response({ credits: { balance: "1" } })
  })
  for (const suffix of ["?", "#"]) {
    const plugin = await makeSite(target, { url: base + suffix })
    const result = await read(plugin)
    assert.equal(result.signIn, "kept")
    assert.ok(result.error)
    assert.equal(result.user, account.accountId)
  }
  assert.deepEqual(calls, [])
})

const autoTarget = { apiKey: scopedKey }
const listPath = "/api/v1/admin/accounts"
const openAIAccount = (id, name) => ({ id, name, platform: "openai", type: "oauth" })
const pageOf = (page, pages, items) => response({ page, pages, items })
const quotaPath = (id) => `/api/v1/admin/openai/accounts/${id}/quota`

test("auto-discovery walks every page and exposes separate read-only windows per Codex account", async (context) => {
  const calls = []
  context.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input)
    calls.push(url.pathname + url.search)
    if (url.pathname.endsWith("/v1/usage")) return Response.json({ balance: 9 })
    assert.equal(url.origin, "https://sub2api.example")
    assert.equal(init.redirect, "error")
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { accept: "application/json", "x-api-key": scopedKey })
    if (url.pathname === "/prefix" + listPath) {
      assert.equal(url.searchParams.get("platform"), "openai")
      assert.equal(url.searchParams.get("type"), "oauth")
      assert.equal(url.searchParams.get("page_size"), "100")
      if (url.searchParams.get("page") === "1") return pageOf(1, 2, [openAIAccount(43, "Main"), { ...openAIAccount(83), type: "apikey" }])
      assert.equal(url.searchParams.get("page"), "2")
      return pageOf(2, 2, [
        openAIAccount(42, "Main"), openAIAccount(43, "Repeated"),
        { ...openAIAccount(81), platform: "anthropic" }, openAIAccount("92", "Invalid"),
      ])
    }
    if (url.pathname === "/prefix" + quotaPath(42)) return response({
      fetched_at: 1700000000,
      rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_after_seconds: 60 } },
      credits: { balance: "8.25" },
      rate_limit_reset_credits: { available_count: 2, credits: [{ expires_at: "2030-05-15T10:00:00Z", secret: "do-not-project" }] },
    })
    if (url.pathname === "/prefix" + quotaPath(43)) return response({
      rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: 1700001111 } },
    })
    assert.fail("unexpected request " + url.pathname)
  })
  const plugin = await makeSite(autoTarget, { headers: { "x-site": "value" } }, { headers: { "x-global": "value" } })
  const auth = { ...account, metadata: { baseURL: "https://other.invalid", headers: { "x-account": "value" }, adminUsage: target } }
  const quota = await read(plugin, auth)
  assert.equal(quota.signIn, "kept")
  assert.equal(quota.error, undefined)
  assert.equal(quota.resets, undefined)
  assert.deepEqual(quota.windows.map(({ pool, name }) => [pool, name]), [
    ["Main (#42)", "5 hours"], ["Main (#42)", "Credits"], ["Main (#42)", "Resets"], ["Main (#43)", "7 days"],
  ])
  assert.ok(quota.windows.every(({ aside }) => aside))
  assert.equal(quota.windows[0].used, 100)
  assert.equal(quota.windows[0].resetsAt, "2023-11-14T22:14:20.000Z")
  assert.equal(quota.windows[1].balance, 8.25)
  assert.equal(quota.windows[2].display, "2")
  assert.equal(quota.windows[2].runsOutAt, "2030-05-15T10:00:00.000Z")
  assert.equal(quota.windows[3].used, 20)
  assert.doesNotMatch(JSON.stringify(quota), /do-not-project|adm_sc_/)
  assert.equal(calls.length, 4)
  assert.equal((await plugin.auth.loader(async () => auth)).apiKey, auth.key)
})

test("auto-discovery bounds quota requests and retains useful readings when individual accounts fail", async (context) => {
  const ids = Array.from({ length: 12 }, (_, index) => index + 1)
  let active = 0
  let peak = 0
  const checked = []
  const labels = { 2: scopedKey, 3: "example@example.com", 4: "Mobile 19900002213" }
  context.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input)
    if (pathname === "/prefix" + listPath) return pageOf(1, 1, ids.map((id) => openAIAccount(id, labels[id] ?? "")))
    const id = Number(pathname.split("/").at(-2))
    checked.push(id)
    active++
    peak = Math.max(active, peak)
    await new Promise((resolve) => setImmediate(resolve))
    active--
    if (id === 1) return new Response("do-not-project", { status: 403 })
    if (id === 2) return response({})
    return response({ credits: { balance: String(id) } })
  })
  const plugin = await makeSite(autoTarget)
  const second = { ...account, key: "sk-second", accountId: "Second login" }
  const [quota, other] = await Promise.all([read(plugin), read(plugin, second)])
  assert.equal(quota.error, undefined)
  assert.equal(other.user, second.accountId)
  assert.deepEqual(other.windows, quota.windows)
  assert.deepEqual(checked.toSorted((left, right) => left - right), ids)
  assert.ok(peak > 1 && peak <= 4)
  assert.equal(quota.windows.length, ids.length)
  assert.equal(quota.windows[0].pool, "#1")
  assert.match(quota.windows[0].display, /HTTP 403/)
  assert.equal(quota.windows[0].used, undefined)
  assert.equal(quota.windows[1].pool, "#2")
  assert.equal(quota.windows[1].used, undefined)
  assert.equal(quota.windows[2].pool, "e***@*** (#3)")
  assert.equal(quota.windows[3].pool, "Mobile 199****2213 (#4)")
  assert.equal(quota.windows.at(-1).balance, 12)
  assert.doesNotMatch(JSON.stringify(quota), /do-not-project|adm_sc_|example\.com|19900002213/)
})

test("a quota batch that runs out of time starts the next batch with unfinished accounts", async (context) => {
  const ids = Array.from({ length: 12 }, (_, index) => index + 1)
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const batches = []
  let deadline
  context.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms !== 17_000) return timeout(ms)
    deadline = new AbortController()
    batches.push([])
    return deadline.signal
  })
  context.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const { pathname } = new URL(input)
    if (pathname === "/prefix" + listPath) return pageOf(1, 1, ids.map((id) => openAIAccount(id)))
    const id = Number(pathname.split("/").at(-2))
    const requested = batches.at(-1)
    requested.push(id)
    if (requested.length > 8) {
      if (requested.length === ids.length) deadline.abort(new DOMException("Batch timed out", "TimeoutError"))
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
      signal.throwIfAborted()
    }
    return response({ credits: { balance: String(id) } })
  })
  const plugin = await makeSite(autoTarget, {}, { query: { usageTtlMs: 0 } })
  const first = await read(plugin)
  assert.equal(first.windows.find(({ pool }) => pool === "#12")?.name, "Status")
  const second = await read(plugin)
  assert.equal(second.windows.find(({ pool }) => pool === "#12")?.balance, 12)
  assert.deepEqual(batches[1].slice(0, 4), [9, 10, 11, 12])
  assert.deepEqual(second.windows.map(({ pool }) => pool), ids.map((id) => `#${id}`))
})

test("auto-discovery respects request timeouts without AbortSignal.any", async (context) => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any")
  if (any) {
    delete AbortSignal.any
    context.after(() => Object.defineProperty(AbortSignal, "any", any))
  }
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  let requestTimer
  context.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms !== 1234) return timeout(ms)
    requestTimer = new AbortController()
    return requestTimer.signal
  })
  context.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const { pathname } = new URL(input)
    if (pathname === "/prefix" + listPath) return pageOf(1, 1, [openAIAccount(42), openAIAccount(43)])
    if (pathname === "/prefix" + quotaPath(42)) return response({ credits: { balance: "42" } })
    requestTimer.abort(new DOMException("Request timed out", "TimeoutError"))
    signal.throwIfAborted()
    assert.fail("the request timeout did not abort fetch")
  })
  const quota = await read(await makeSite(autoTarget, {}, { query: { timeoutMs: 1234 } }))
  assert.equal(quota.error, undefined)
  assert.equal(quota.windows.find(({ pool }) => pool === "#42")?.balance, 42)
  assert.match(quota.windows.find(({ pool }) => pool === "#43")?.display ?? "", /超时/)
})

test("auto-discovery requires accounts.read before querying quotas and re-discovers changes after the TTL", async (context) => {
  let now = 1710000000000
  context.mock.method(Date, "now", () => now)
  const requests = []
  let listReply = () => new Response("do-not-project", { status: 403 })
  context.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input)
    requests.push(pathname)
    if (pathname === "/prefix" + listPath) return listReply()
    return response({ credits: { balance: "5" } })
  })
  const plugin = await makeSite(autoTarget, {}, { query: { usageTtlMs: 100 } })
  const failed = await read(plugin)
  assert.equal(failed.signIn, "kept")
  assert.match(failed.error, /accounts\.read/)
  assert.deepEqual(requests, ["/prefix" + listPath])
  assert.doesNotMatch(JSON.stringify(failed), /do-not-project/)
  const list = (accountId) => () => pageOf(1, 1, [openAIAccount(accountId, "")])
  listReply = list(7)
  now += 101
  assert.equal((await read(plugin)).windows[0].pool, "#7")
  listReply = list(8)
  assert.equal((await read(plugin)).windows[0].pool, "#7")
  now += 101
  assert.equal((await read(plugin)).windows[0].pool, "#8")
  listReply = () => pageOf(1, 1, [])
  now += 101
  const empty = await read(plugin)
  assert.match(empty.error, /没有.*账号/)
  assert.deepEqual(empty.windows, [])
})

test("auto-discovery rejects a repeated or invalid page without requesting guessed IDs", async (context) => {
  const paths = []
  context.mock.method(globalThis, "fetch", async (input) => {
    const { pathname, searchParams } = new URL(input)
    paths.push([pathname, searchParams.get("page")])
    return pageOf(1, 2, [openAIAccount(42, "")])
  })
  const result = await read(await makeSite(autoTarget))
  assert.ok(result.error)
  assert.deepEqual(paths, [["/prefix" + listPath, "1"], ["/prefix" + listPath, "2"]])
})

test("the existing pooled provider can monitor its explicitly configured site without sharing the scoped key", async (context) => {
  const adminCalls = []
  const ordinaryCalls = []
  context.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    if (headers.get("x-api-key") === scopedKey) {
      adminCalls.push(url.href)
      if (url.pathname.endsWith(listPath)) return pageOf(1, 1, [openAIAccount(42, "")])
      return response({ credits: { balance: "4" } })
    }
    ordinaryCalls.push([url.href, headers.get("authorization")])
    return Response.json({ balance: 9 })
  })
  const plugin = await Sub2apiPlugin({}, { url: base, adminUsage: autoTarget })
  const targetLogin = { ...account, metadata: { baseURL: base + "/v1/" } }
  const otherLogin = { ...account, metadata: { baseURL: "https://unrelated.example/prefix" } }
  const otherPathLogin = { ...account, metadata: { baseURL: base + "-other" } }
  assert.equal(plugin.provider.id, "sub2api")
  assert.equal((await read(plugin, targetLogin)).windows?.[0]?.balance, 4)
  for (const login of [otherLogin, otherPathLogin]) assert.equal((await read(plugin, login)).balance, "$9.00")
  assert.deepEqual(adminCalls.map((url) => url.split("?")[0]), [base + listPath, base + path])
  assert.deepEqual(ordinaryCalls, [otherLogin, otherPathLogin].map((login) => [login.metadata.baseURL + "/v1/usage", "Bearer " + account.key]))
  assert.equal((await plugin.auth.loader(async () => targetLogin)).apiKey, account.key)
})
