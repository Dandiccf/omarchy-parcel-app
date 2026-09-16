const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const Model = require("../Model.js")

// Run the actual response handler with synthetic deliveries, without starting
// the shell, reading a user's cache, or issuing an API request.
const qml = fs.readFileSync(path.join(__dirname, "../Panel.qml"), "utf8")
const applyRaw = qml.match(/^  function applyRaw\(.*?^  }/ms)[0]

function delivery(tracking, status = 2) {
  return { carrier_code: "au", tracking_number: tracking, description: tracking, status_code: status, events: [] }
}

function panel() {
  const notifications = []
  const root = {
    carriers: {}, deliveries: [], everLoaded: false, notificationsEnabled: true,
    filterMode: "active", displayedMode: "", cursor: 0, expandedIndex: -1,
    pendingRefresh: false, notify(changes) { notifications.push(...changes) }
  }
  const context = vm.createContext({ root, Model })
  vm.runInContext(applyRaw, context)
  return {
    root, notifications,
    apply(deliveries, extra = {}) {
      context.applyRaw(JSON.stringify({ ok: true, mode: root.filterMode, fetchedAt: 1787000000,
        cached: false, stale: false, deliveries, ...extra }))
    }
  }
}

test("refresh preserves selected and expanded parcels when urgency changes their order", () => {
  const p = panel()
  p.apply([delivery("A"), delivery("B")])
  p.root.cursor = 1
  p.root.expandedIndex = 1
  p.apply([delivery("A"), delivery("B", 4)])
  assert.equal(p.root.deliveries[p.root.cursor].trackingNumber, "B")
  assert.equal(p.root.deliveries[p.root.expandedIndex].trackingNumber, "B")
  assert.equal(p.notifications.length, 1)
})

test("removing an expanded parcel collapses it instead of expanding its replacement", () => {
  const p = panel()
  p.apply([delivery("A"), delivery("B"), delivery("C")])
  p.root.cursor = 1
  p.root.expandedIndex = 1
  p.apply([delivery("A"), delivery("C")])
  assert.equal(p.root.cursor, 1)
  assert.equal(p.root.expandedIndex, -1)
  p.apply([])
  assert.equal(p.root.cursor, 0)
  assert.equal(p.root.expandedIndex, -1)
})

test("switching filter mode does not notify about parcels excluded by that filter", () => {
  const p = panel()
  p.root.filterMode = "recent"
  p.apply([delivery("A"), delivery("B", 1)])
  p.root.filterMode = "active"
  p.apply([delivery("A")])
  assert.equal(p.notifications.length, 0)
  p.apply([delivery("A", 4)])
  assert.equal(p.notifications.length, 1, "subsequent changes in the same filter still notify")
})

test("stale fallback data never sends status-change notifications", () => {
  const p = panel()
  p.apply([delivery("A")])
  p.apply([delivery("A", 4)], { stale: true, cached: false, error: "network" })
  assert.equal(p.notifications.length, 0)
  assert.equal(p.root.stale, true)
})

test("a response for a superseded filter cannot replace displayed parcels", () => {
  const p = panel()
  p.apply([delivery("A")])
  p.root.filterMode = "recent"
  p.apply([delivery("B")], { mode: "active" })
  assert.equal(p.root.deliveries[0].trackingNumber, "A")
  assert.equal(p.root.pendingRefresh, true)
  assert.equal(p.notifications.length, 0)
})
