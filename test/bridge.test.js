const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")

const script = path.join(__dirname, "../bin/parcel-api")
const fresh = { success: true, deliveries: [{ carrier_code: "au", tracking_number: "NEW", status_code: 2 }] }
const cached = { ok: true, mode: "active", fetchedAt: 1787000000, cached: false, stale: false,
  deliveries: [{ carrier_code: "au", tracking_number: "OLD", status_code: 2 }] }

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parcel-bridge-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bin = path.join(dir, "bin")
  const state = path.join(dir, "state")
  const cacheDir = path.join(state, "omarchy/parcel")
  fs.mkdirSync(bin)
  fs.mkdirSync(cacheDir, { recursive: true })
  const response = path.join(dir, "response")
  const calls = path.join(dir, "calls")
  fs.writeFileSync(response, JSON.stringify(fresh))
  fs.writeFileSync(calls, "")
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/bash
cat >/dev/null
printf 'request\\n' >> "$FIXTURE_CALLS"
cat "$FIXTURE_RESPONSE"
printf '%s' "$FIXTURE_HTTP" >&2
exit "$FIXTURE_EXIT"
`, { mode: 0o755 })
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
    XDG_STATE_HOME: state, TMPDIR: dir, PARCEL_API_KEY: "fixture-key-not-a-real-secret",
    FIXTURE_RESPONSE: response, FIXTURE_CALLS: calls, FIXTURE_HTTP: "200", FIXTURE_EXIT: "0" }
  return {
    env, cacheDir,
    respond(raw) { fs.writeFileSync(response, typeof raw === "string" ? raw : JSON.stringify(raw)) },
    cache(raw, name = "deliveries-active.json", age = 0) {
      const file = path.join(cacheDir, name)
      fs.writeFileSync(file, typeof raw === "string" ? raw : JSON.stringify(raw))
      const time = new Date(Date.now() - age * 1000)
      fs.utimesSync(file, time, time)
    },
    requests() { return fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).length },
    run(...args) { return spawnSync(script, args, { env, encoding: "utf8", timeout: 10000, maxBuffer: 3 * 1024 * 1024 }) },
    json(...args) {
      const result = this.run(...args)
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    }
  }
}

test("a valid warm cache avoids the network and keeps private permissions", t => {
  const f = fixture(t)
  assert.equal(f.json("deliveries").deliveries[0].tracking_number, "NEW")
  assert.equal(f.json("deliveries", "--max-age", "600").cached, true)
  assert.equal(f.requests(), 1)
  assert.equal(fs.statSync(path.join(f.cacheDir, "deliveries-active.json")).mode & 0o777, 0o600)
})

test("invalid warm delivery caches are replaced instead of hiding behind the TTL", t => {
  const f = fixture(t)
  for (const invalid of [{}, { ...cached, deliveries: null }, { ...cached, mode: "recent" },
    { ...cached, fetchedAt: "yesterday" }, JSON.stringify(cached) + "\n" + JSON.stringify(cached)]) {
    f.cache(invalid)
    const result = f.json("deliveries", "--max-age", "600")
    assert.equal(result.ok, true)
    assert.equal(result.cached, false)
    assert.equal(result.deliveries[0].tracking_number, "NEW")
  }
  assert.equal(f.requests(), 5)
})

test("offline fallback is marked cached and stale and preserves the last good cache", t => {
  const f = fixture(t)
  f.cache(cached, "deliveries-active.json", 1000)
  f.env.FIXTURE_EXIT = "7"
  f.respond("")
  const result = f.json("deliveries")
  assert.equal(result.ok, true)
  assert.equal(result.stale, true)
  assert.equal(result.cached, true)
  assert.equal(result.error, "network")
  assert.equal(result.deliveries[0].tracking_number, "OLD")
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.cacheDir, "deliveries-active.json"))), cached)
})

test("an invalid offline cache cannot masquerade as a successful fallback", t => {
  const f = fixture(t)
  f.cache({ ...cached, deliveries: null }, "deliveries-active.json", 1000)
  f.env.FIXTURE_EXIT = "7"
  const result = f.json("deliveries")
  assert.equal(result.ok, false)
  assert.equal(result.error, "network")
})

test("HTTP 429 preserves cached data and authentication errors remain explicit", t => {
  const f = fixture(t)
  f.cache(cached, "deliveries-active.json", 1000)
  f.env.FIXTURE_HTTP = "429"
  assert.equal(f.json("deliveries").error, "rate-limited")
  f.env.FIXTURE_HTTP = "401"
  const auth = f.json("deliveries")
  assert.equal(auth.ok, false)
  assert.equal(auth.error, "auth")
})

test("HTTP bodies must contain exactly one JSON object with a boolean success flag", t => {
  const f = fixture(t)
  for (const body of ["null\n" + JSON.stringify(fresh), JSON.stringify(fresh) + "\n" + JSON.stringify(fresh),
    { ...fresh, success: "true" }, { ...fresh, deliveries: null }]) {
    f.respond(body)
    const result = f.json("deliveries")
    assert.equal(result.ok, false)
    assert.equal(result.error, "bad-response")
    assert.equal(fs.existsSync(path.join(f.cacheDir, "deliveries-active.json")), false)
  }
})

test("add reports malformed HTTP bodies with a useful error", t => {
  const f = fixture(t)
  for (const body of ["<html>Bad gateway</html>", { success: "true" }]) {
    f.respond(body)
    const result = f.json("add", "TEST123", "au", "Test shipment")
    assert.equal(result.ok, false)
    assert.equal(result.error, "bad-response")
    assert.ok(result.message.length > 0)
  }
  f.respond({ success: true })
  assert.equal(f.json("add", "TEST123", "au", "Test shipment").ok, true)
})

test("bad and oversized responses never replace a good deliveries cache", t => {
  const f = fixture(t)
  f.cache(cached, "deliveries-active.json", 1000)
  for (const [body, error] of [["<html>Bad gateway</html>", "bad-response"],
    ["x".repeat(1024 * 1024 + 100), "too-large"]]) {
    f.respond(body)
    const result = f.json("deliveries")
    assert.equal(result.stale, true)
    assert.equal(result.cached, true)
    assert.equal(result.error, error)
    assert.equal(result.deliveries[0].tracking_number, "OLD")
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.cacheDir, "deliveries-active.json"))), cached)
  }
  assert.equal(f.json("add", "TEST123", "au", "Test shipment").error, "too-large")
})

test("invalid carrier caches fall back to the bundled map", t => {
  const f = fixture(t)
  for (const cache of ["null", "[]", "{}\n{}"]) {
    f.cache(cache, "carriers.json")
    const result = f.json("carriers")
    assert.equal(result.source, "bundled")
    assert.ok(result.carriers.au)
  }
})

test("a malformed carrier refresh preserves the previous carrier map", t => {
  const f = fixture(t)
  f.cache({ au: { name: "Example carrier" } }, "carriers.json")
  f.respond('{}\n{"au":{"name":"Replacement"}}')
  const result = f.json("carriers", "--refresh")
  assert.equal(result.source, "cache")
  assert.equal(result.carriers.au.name, "Example carrier")
})

test("max-age is decimal and a missing argument is a usage error", t => {
  const f = fixture(t)
  f.cache(cached, "deliveries-active.json", 20)
  assert.equal(f.json("deliveries", "--max-age", "060").cached, true)
  assert.equal(f.requests(), 0)
  assert.equal(f.json("deliveries", "--max-age", "008").ok, true)
  const result = f.run("deliveries", "--max-age")
  assert.equal(result.status, 64)
  assert.equal(f.run("deliveries", "--max-age", "99999999999999999999").status, 64)
})
