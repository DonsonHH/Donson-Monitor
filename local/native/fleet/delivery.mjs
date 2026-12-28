// Serialize a node's HTTP/WS deliveries without delaying unrelated nodes. A structural
// change drains earlier writes, then installs the new visibility and policy atomically.
export function deliveries() {
  const running = new Map()
  let barrier = Promise.resolve()
  const settle = (p) =>
    p.then(
      () => {},
      () => {},
    )
  function write(uuid, work) {
    const previous = running.get(uuid)
    const result = Promise.all([barrier, previous]).then(work)
    const complete = settle(result)
    running.set(uuid, complete)
    complete.then(() => {
      if (running.get(uuid) === complete) running.delete(uuid)
    })
    return result
  }
  function exclusive(work) {
    const result = Promise.all([barrier, ...running.values()]).then(work)
    barrier = settle(result)
    return result
  }
  return { write, exclusive, drain: () => Promise.all([barrier, ...running.values()]) }
}
