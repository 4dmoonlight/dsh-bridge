// Only idempotent state reads use cursors. Rebuild after a Hub restart, journal
// eviction or a missing base row. No command, body or browser request is replayed.
export function stateReader(log = () => {}, feed) {
  let owner, cursor, rows = [], generation = 0
  return async function read(scope, fetchPage) {
    if (owner !== scope) { owner = scope; cursor = undefined; rows = [] }
    const request = ++generation
    const base = cursor
    const previousRows = rows
    let page = await fetchPage(base || 'start')
    if (!Array.isArray(page?.devices)) throw new Error('invalid_hub_response')
    let next = page.devices
    if (page.mode === 'delta') {
      const known = new Map(previousRows.map(row => [row.device_id, row]))
      for (const row of page.devices) known.set(row.device_id, row)
      if (!base || page.base !== base || !Array.isArray(page.members) || page.members.some(m => !known.has(m.device_id))) {
        page = await fetchPage('start')
        if (!Array.isArray(page?.devices) || page.mode === 'delta') throw new Error('invalid_hub_response')
        next = page.devices
      } else next = page.members.map(member => ({ ...known.get(member.device_id), ...member }))
    }
    if (owner !== scope) throw new Error('state_scope_changed')
    if (request === generation) {
      const meta = { feed, changed: page.devices.length, seq: Number(page.cursor?.split('.').at(-1)) }
      if (page.mode === 'snapshot') log(base ? 'state.resync' : 'state.snapshot', meta)
      else if (page.mode === 'delta' && base !== page.cursor) log('state.catchup', meta)
      cursor = page.cursor
      rows = next
    }
    return { devices: next, ...(typeof page.control_ready === 'boolean' && { control_ready: page.control_ready }) }
  }
}
