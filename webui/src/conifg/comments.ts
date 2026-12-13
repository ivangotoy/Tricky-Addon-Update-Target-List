// '#' comment lines of a config file, kept across a save that rebuilds the file from parsed data.
// Each comment is written back above the line it stood above (matched by key). When that line is gone,
// it goes above the next remaining line of the same section, else after the section's last line, else (no
// line left) right below the section's header, or at the top for a file without headers. The comments of a
// section whose header is gone, and of a gone header, are dropped. Comments after the last line stay at the end.

export interface KeyedLine {
  // lines of one section relocate comments among themselves; null: never relocates
  section: string | null
  key: string
}

export interface OutputLine extends KeyedLine {
  text: string
}

export class Comments {
  #before = new Map<string, string[]>()
  #sectionOf = new Map<string, string | null>()
  #order = new Map<string, string[]>()
  #tail: string[] = []

  // keyOf is called once per non-blank, non-comment line, in file order
  static read(raw: string, keyOf: (trimmed: string) => KeyedLine): Comments {
    const c = new Comments()
    let pending: string[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      if (trimmed.startsWith('#')) {
        pending.push(line.trimEnd())
        continue
      }
      const { section, key } = keyOf(trimmed)
      if (!c.#sectionOf.has(key)) {
        c.#sectionOf.set(key, section)
        if (section !== null) {
          if (!c.#order.has(section)) c.#order.set(section, [])
          c.#order.get(section)!.push(key)
        }
      }
      if (pending.length) {
        c.#before.set(key, [...(c.#before.get(key) ?? []), ...pending])
        pending = []
      }
    }
    c.#tail = pending
    return c
  }

  // header: key of a section's header line (omitted: the file has no headers)
  apply(out: OutputLine[], header?: (section: string) => string): string[] {
    const present = new Set(out.map(l => l.key))
    const before = new Map<string, string[]>()
    const sectionEnd = new Map<string, string[]>()
    const add = (map: Map<string, string[]>, key: string, lines: string[]) => map.set(key, [...(map.get(key) ?? []), ...lines])
    for (const [key, lines] of this.#before) {
      if (present.has(key)) {
        add(before, key, lines)
        continue
      }
      const section = this.#sectionOf.get(key) ?? null
      if (section === null) continue
      const order = this.#order.get(section)!
      const next = order.slice(order.indexOf(key) + 1).find(k => present.has(k))
      if (next !== undefined) add(before, next, lines)
      else add(sectionEnd, section, lines)
    }
    const lastOfSection = new Map<string, number>()
    out.forEach((l, i) => { if (l.section !== null) lastOfSection.set(l.section, i) })
    // sections left without lines: below their header, or at the top
    const belowHeader = new Map<string, string[]>()
    const top: string[] = []
    for (const [section, lines] of sectionEnd) {
      if (lastOfSection.has(section)) continue
      if (!header) top.push(...lines)
      else if (present.has(header(section))) add(belowHeader, header(section), lines)
    }
    const result: string[] = [...top]
    const written = new Set<string>()
    out.forEach((l, i) => {
      const first = !written.has(l.key)
      if (first) {
        result.push(...(before.get(l.key) ?? []))
        written.add(l.key)
      }
      result.push(l.text)
      if (first) result.push(...(belowHeader.get(l.key) ?? []))
      if (l.section !== null && lastOfSection.get(l.section) === i) result.push(...(sectionEnd.get(l.section) ?? []))
    })
    return [...result, ...this.#tail]
  }
}
