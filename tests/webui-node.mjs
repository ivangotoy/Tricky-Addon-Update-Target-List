// Runs the real webui/src TypeScript modules under host node (built-in type stripping, no npm packages):
// npm imports are replaced by stubs, styles/assets by empty modules, import.meta.env.DEV is false, and the
// kernelsu-alt exec stub runs each command in sh with /data/adb and /storage/emulated/0 moved under a throwaway root.
// Usage: node tests/webui-node.mjs <webui/src dir> <empty scratch dir> <case>   (exit 0 = case passed)
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [srcDir, root, caseName] = process.argv.slice(2)
if (!srcDir || !root || !caseName) {
  console.error('usage: webui-node.mjs <webui/src> <scratch dir> <case>')
  process.exit(2)
}

const STUBS = {
  'kernelsu-alt': `
export const io = { support: false }
export function isKsuWebui() { return true }
export function exec(command) { return globalThis.__taExec(command) }
export function spawn(command, args, options) {
  if (!globalThis.__taSpawn) throw new Error('spawn is not stubbed')
  return globalThis.__taSpawn(command, args, options)
}
export function toast() {}
export const pm = globalThis.__taPm ?? {}
`,
  // markdown rendering itself is not under test: the text is passed through
  marked: `
export const marked = { use() {}, parse: (text) => text }
`,
  // dialog/system_app.ts imports a component class as a value (main.ts loads it)
  '@material/web/all': `
export class MdFilledButton {}
export default {}
`,
  // the cases check OhMyKeymint field rules only, not its TOML round trip
  'smol-toml': `
export function parse() { throw new Error('smol-toml is not stubbed') }
export function stringify() { throw new Error('smol-toml is not stubbed') }
`,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^(node:|file:|stub:)/.test(specifier)) return nextResolve(specifier, context)
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) return { url: `stub:${specifier}`, shortCircuit: true }
    if (/\.(s?css|woff2?|png|svg)(\?.*)?$/.test(specifier) || specifier.includes('?')) return { url: 'stub:asset', shortCircuit: true }
    const base = new URL(specifier, context.parentURL)
    for (const candidate of [base.href, `${base.href}.ts`, `${base.href}/index.ts`]) {
      const path = fileURLToPath(candidate)
      if (existsSync(path) && statSync(path).isFile()) return { url: candidate, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      return { format: 'module', source: STUBS[url.slice(5)] ?? 'export default {}', shortCircuit: true }
    }
    const result = nextLoad(url, context)
    if (!url.endsWith('.ts')) return result
    return { ...result, source: `import.meta.env = { DEV: false };${String(result.source)}` }
  },
})

// device paths of a command or a file name, moved under the scratch root
const dev = (path) => path.replace(/\/data\/adb|\/storage\/emulated\/0/g, m => join(root, m))
globalThis.__taExec = async (command) => {
  const r = spawnSync('sh', ['-c', dev(command)], { encoding: 'utf8' })
  return { errno: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
}
const load = (rel) => import(pathToFileURL(join(srcDir, rel)).href)
const fail = (msg) => { throw new Error(msg) }
const put = (path, data) => {
  mkdirSync(dev(path).replace(/\/[^/]*$/, ''), { recursive: true })
  writeFileSync(dev(path), data)
}
const get = (path) => readFileSync(dev(path), 'utf8')
const expect = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}
// minimal DOM stand-ins for modules that only touch these
class FakeClassList {
  #set = new Set()
  constructor(...names) { names.forEach(n => this.#set.add(n)) }
  add(...n) { n.forEach(x => this.#set.add(x)) }
  remove(...n) { n.forEach(x => this.#set.delete(x)) }
  contains(n) { return this.#set.has(n) }
  toggle(n, on) { (on ?? !this.#set.has(n)) ? this.#set.add(n) : this.#set.delete(n) }
}
// the whole-file checks of TEESimulator's ConfigStore.kt (v4.x): a file failing one is refused and the previous one kept
const teesProblems = (cfg) => {
  const out = []
  const profiles = Object.entries(cfg.profiles ?? {})
  if (cfg.version !== 1) out.push('version')
  if (profiles.length === 0) out.push('no profiles')
  for (const [id, p] of profiles) {
    if (!String(p.keybox ?? '').trim()) out.push(`${id}: no keybox`)
    if (!(Array.isArray(p.apps) && p.apps.length) && p.autoIncludeNewApps !== true) out.push(`${id}: no apps`)
  }
  if (profiles.filter(([, p]) => p.applyProperties === true).length > 1) out.push('two applyProperties')
  if (profiles.filter(([, p]) => p.autoIncludeNewApps === true).length > 1) out.push('two autoIncludeNewApps')
  return out
}
// stand-in DOM for FileSelector: one fake element per selector (reset() starts a fresh set), list items as appended
const selectorDom = () => {
  class FakeEl {
    #html = ''
    children = []
    classList = new FakeClassList()
    style = {}
    get innerHTML() { return this.#html }
    set innerHTML(v) { this.#html = v; this.children = [] }
    appendChild(c) { this.children.push(c) }
    querySelector(sel) { return els(sel) }
    scrollTo() {}
    show() {}
    close() {}
    getOpenAnimation() { return {} }
    getCloseAnimation() { return {} }
  }
  let map = new Map()
  const els = (sel) => map.get(sel) ?? map.set(sel, new FakeEl()).get(sel)
  globalThis.document = { createElement: (tag) => (tag === 'template' ? { content: { querySelector: els } } : new FakeEl()) }
  return { els, reset: () => { map = new Map() } }
}
// the name a file list item shows
const itemName = (item) => (item.innerHTML.match(/<span>([^<]*)<\/span>/) ?? [])[1]
const SP = '/data/adb/tricky_store/security_patch.txt'
const TEE = '/data/adb/teesim/config.json'

const CASES = {
  // a runtime webroot that is the link service.sh made to this module's webui is not a built-in WebUI: the module is
  // hidden (showModule acts); a real webroot directory in the runtime keeps it visible (TEESimulator: own module id)
  async 'module-visible'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { ConfigTeeSimulator } = await load('conifg/teesimulator/config_teesimulator.ts')
    mkdirSync(dev('/data/adb/modules/TA_utl/webui'), { recursive: true })
    mkdirSync(dev('/data/adb/modules/tricky_store'), { recursive: true })
    symlinkSync(dev('/data/adb/modules/TA_utl/webui'), dev('/data/adb/modules/tricky_store/webroot'))
    const linked = await new ConfigLegacy('tricky_store').isModuleVisible
    rmSync(dev('/data/adb/modules/tricky_store/webroot'))
    mkdirSync(dev('/data/adb/modules/tricky_store/webroot'))
    const builtIn = await new ConfigLegacy('tricky_store').isModuleVisible
    mkdirSync(dev('/data/adb/modules/teesim/webroot'), { recursive: true })
    const tees = await new ConfigTeeSimulator().isModuleVisible
    const missing = await new ConfigLegacy('no_such_module').isModuleVisible
    // the id comes from the runtime's module.prop: a quote in it must not end the shell word
    await new ConfigLegacy("x'; touch /data/adb/injected; '").isModuleVisible
    if (existsSync(dev('/data/adb/injected'))) fail('module id ran as a shell command')
    if (linked !== false || builtIn !== true || tees !== true || missing !== false) {
      fail(`linked ${linked} (want false), built-in ${builtIn} (want true), teesim ${tees} (want true), missing ${missing} (want false)`)
    }
  },

  // F60: only a document with a complete Key block holding a PrivateKey replaces keybox.xml (the bundled AOSP keybox passes)
  async 'keybox-check'() {
    const { Keybox } = await load('keybox/keybox.ts')
    const kb = new Keybox({}, { configPath: '/data/adb/tricky_store' }, {}, { show() {} })
    const path = '/data/adb/tricky_store/keybox.xml'
    put(path, 'previous keybox\n')
    for (const bad of ['<!DOCTYPE html><html><body>rate limited</body></html>', '{"error":"not found"}', ' \n',
      '<?xml version="1.0"?>\n<AndroidAttestation>\n<Keybox DeviceID="x">\n<Key algorithm="ecdsa">\n<PrivateKey format="pem">\nAAAA']) {
      expect(`refused ${JSON.stringify(bad.slice(0, 20))}`, await kb.setKeybox(bad), false)
    }
    expect('keybox.xml after refusals', get(path), 'previous keybox\n')
    // a document without the AndroidAttestation/Keybox wrappers (read by OhMyKeymint's Key-block parser) is kept
    expect('bare Key block accepted', await kb.setKeybox('<Key algorithm="ecdsa"><PrivateKey format="pem">x</PrivateKey></Key>'), true)
    expect('single-quoted attribute accepted', await kb.setKeybox("<AndroidAttestation><Keybox><Key algorithm='rsa'><PrivateKey>x</PrivateKey></Key></Keybox></AndroidAttestation>"), true)
    const hex = readFileSync(join(srcDir, '../../module/common/.default'), 'utf8').replace(/\s/g, '')
    const aosp = Buffer.from(Buffer.from(hex, 'hex').toString('utf8'), 'base64').toString('utf8')
    expect('bundled AOSP keybox accepted', await kb.setKeybox(aosp), true)
    expect('keybox.xml', get(path).trim(), aosp.trim())
  },

  // F64: a profile left without apps (its apps untargeted) is not written: TEESimulator refuses the whole file for it
  async 'tees-empty-profile'() {
    const { ConfigTeeSimulator } = await load('conifg/teesimulator/config_teesimulator.ts')
    put(TEE, JSON.stringify({ version: 1, profiles: {
      main: { keybox: 'keybox.xml', mode: 'patch', apps: ['com.example.one'] },
      work: { keybox: 'keybox.xml', mode: 'patch', apps: ['com.example.two'] },
    } }))
    const c = new ConfigTeeSimulator()
    await c.read()
    c.pop('target', 'com.example.two')
    await c.write()
    const cfg = JSON.parse(get(TEE))
    expect('problems', teesProblems(cfg), [])
    expect('profiles', Object.keys(cfg.profiles), ['main'])
    // a profile created in the dialog is kept in memory and written once an app is given to it
    let shown = null
    const editor = { getField: () => undefined, setPolicy: p => { shown = p }, getPolicy: () => null }
    const name = c.policySchema.getField('profile').onSelect('profile_new', editor, 'global', 'main')
    await c.write()
    expect('new profile not written yet', Object.keys(JSON.parse(get(TEE)).profiles), ['main'])
    c.set('com.example.one', { ...shown, profile: name })
    await c.write()
    const next = JSON.parse(get(TEE))
    expect('problems after assign', teesProblems(next), [])
    expect('apps after assign', [next.profiles.main?.apps, next.profiles[name]?.apps], [undefined, ['com.example.one']])
  },

  // F65: a new profile does not copy the first profile's applyProperties or autoIncludeNewApps (at most one each)
  async 'tees-new-profile'() {
    const { ConfigTeeSimulator } = await load('conifg/teesimulator/config_teesimulator.ts')
    put(TEE, JSON.stringify({ version: 1, profiles: {
      main: { keybox: 'keybox.xml', mode: 'patch', applyProperties: true, autoIncludeNewApps: true, apps: ['com.example.one'] },
    } }))
    const c = new ConfigTeeSimulator()
    await c.read()
    let shown = null
    const editor = { getField: () => undefined, setPolicy: p => { shown = p }, getPolicy: () => null }
    const name = c.policySchema.getField('profile').onSelect('profile_new', editor, 'global', 'main')
    c.push('target', 'com.example.two')
    c.set('com.example.two', { ...shown, profile: name })
    await c.write()
    const cfg = JSON.parse(get(TEE))
    expect('problems', teesProblems(cfg), [])
    expect('apps', [cfg.profiles.main.apps, cfg.profiles[name].apps], [['com.example.one'], ['com.example.two']])
    expect('main keeps its flags', [cfg.profiles.main.applyProperties, cfg.profiles.main.autoIncludeNewApps], [true, true])
  },

  // F55: security_patch.txt per-package blocks survive a default-policy save; only the lines above the first header are globals
  async 'legacy-blocks'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    put('/data/adb/tricky_store/target.txt', 'com.example.one\n')
    put(SP, 'system=202601\n\n[com.example.one]\nsystem=prop\nboot=no\n')
    const c = new ConfigLegacy()
    await c.read()
    expect('globals read', c.get('default_policy'), { os_patch: '202601' })
    c.set('default_policy', { os_patch: '202605', boot_patch: '20260505', vendor_patch: 'no' })
    await c.write()
    expect('security_patch.txt', get(SP), 'system=202605\nboot=20260505\nvendor=no\n\n[com.example.one]\nsystem=prop\nboot=no\n')
  },

  // F57: a target-list save leaves security_patch.txt (comments, all-"no" file) alone when the default policy did not change
  async 'legacy-untouched'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const sp = '# made by hand\nsystem=no\nboot=no\nvendor=no\n'
    put('/data/adb/tricky_store/target.txt', 'com.example.one\n')
    put(SP, sp)
    const c = new ConfigLegacy()
    await c.read()
    c.push('target', 'com.example.two')
    await c.write()
    expect('security_patch.txt', get(SP), sp)
    expect('target.txt', get('/data/adb/tricky_store/target.txt'), 'com.example.one\ncom.example.two\n')
  },

  // the same date in all three fields becomes one all= line; system keeps only the month of a date without dashes
  async 'legacy-all'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    put('/data/adb/tricky_store/target.txt', 'com.example.one\n')
    const cases = [
      [{ os_patch: '202605', vendor_patch: '20260505', boot_patch: '20260505' }, 'all=20260505\n'],
      [{ os_patch: '2026-05-05', vendor_patch: '2026-05-05', boot_patch: '2026-05-05' }, 'all=2026-05-05\n'],
      [{ os_patch: '202604', vendor_patch: '20260505', boot_patch: '20260505' }, 'system=202604\nboot=20260505\nvendor=20260505\n'],
      [{ os_patch: 'prop', vendor_patch: 'prop', boot_patch: 'prop' }, 'system=prop\nboot=prop\nvendor=prop\n'],
    ]
    for (const [policy, want] of cases) {
      put(SP, 'system=202601\n\n[com.example.one]\nboot=no\n')
      const c = new ConfigLegacy()
      await c.read()
      c.set('default_policy', policy)
      await c.write()
      expect(`written for ${policy.os_patch}`, get(SP), `${want}\n[com.example.one]\nboot=no\n`)
      await c.read()
      const { os_patch, vendor_patch, boot_patch } = c.get('default_policy')
      expect(`read back ${policy.os_patch}`, { os_patch, vendor_patch, boot_patch }, policy)
    }
  },

  // `pkg # note` is the app pkg for the readers that cut the line at '#'; a save keeps the note, on the line above
  async 'inline-comments'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const path = '/data/adb/tricky_store/target.txt'
    put(path, '# apps # mine\ncom.example.one # bank\n  com.example.two! #wallet\ncom.example.three\n')
    const c = new ConfigLegacy()
    await c.read()
    expect('target', c.get('target'), ['com.example.one', 'com.example.two!', 'com.example.three'])
    expect('mode', c.get('com.example.two'), { app_mode: 'mode_certificate_generating' })
    await c.write()
    expect('target.txt', get(path), '# apps # mine\n# bank\ncom.example.one\n#wallet\ncom.example.two!\ncom.example.three\n')
  },

  // F53/F56: legacy patch fields take the documented values and are long enough to type them
  async 'legacy-grammar'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const schema = new ConfigLegacy().policySchema
    for (const key of ['os_patch', 'vendor_patch', 'boot_patch']) {
      const meta = schema.getField(key)
      expect(`${key} maxlength`, meta.maxlength, 14)
      for (const v of ['2026-05-05', '20260505', '202605', 'YYYY-MM-DD', 'yyyymm05', 'prop', 'no', 'device_default']) {
        expect(`${key} accepts ${v}`, meta.validate(v), true)
      }
      expect(`${key} refuses 2026-5`, meta.validate('2026-5') === true, false)
    }
    // F66: a file using TEESimulator's `today` is read, passes the form and is written back
    put('/data/adb/tricky_store/target.txt', 'com.example.one\n')
    put(SP, 'today\n')
    const c = new ConfigLegacy()
    await c.read()
    const policy = c.get('default_policy')
    expect('read', policy, { os_patch: 'today', boot_patch: 'today', vendor_patch: 'today' })
    for (const [key, v] of Object.entries(policy)) expect(`${key} valid`, c.policySchema.getField(key).validate(v), true)
    c.set('default_policy', { ...policy, vendor_patch: '2026-05-05' })
    await c.write()
    expect('security_patch.txt', get(SP), 'system=today\nboot=today\nvendor=2026-05-05\n')
  },

  // F67: OhMyKeymint trust values the WebUI accepts are the ones OhMyKeymint loads (it refuses the whole file otherwise)
  async 'omk-grammar'() {
    const { ConfigOhMyKeyMint } = await load('conifg/ohmykeymint/config_ohmykeymint.ts')
    const schema = new ConfigOhMyKeyMint().policySchema
    const ok = (key, v) => schema.getField(key).validate(v) === true
    for (const v of ['auto', '0', '9', '17', '99']) expect(`os_version accepts ${v}`, ok('os_version', v), true)
    for (const v of ['100', '160000', '-1', '16.0']) expect(`os_version refuses ${v}`, ok('os_version', v), false)
    for (const v of ['auto', 'latest', '2026-01-01', '2026-12-31', '2026-02-29']) expect(`security_patch accepts ${v}`, ok('security_patch', v), true)
    for (const v of ['2026-00-05', '2026-13-05', '2026-05-00', '2026-05-32', '20260505']) expect(`security_patch refuses ${v}`, ok('security_patch', v), false)
  },

  // the boot hash dialog copies the hash into OhMyKeymint's vb_hash only when that field accepts it (OhMyKeymint refuses
  // the whole config.toml otherwise); boot_hash itself is saved either way
  async 'omk-boot-hash'() {
    const { ConfigOhMyKeyMint } = await load('conifg/ohmykeymint/config_ohmykeymint.ts')
    const { PropDialog } = await load('dialog/prop.ts')
    const good = 'ab'.repeat(32)
    mkdirSync(dev('/data/adb'), { recursive: true })
    for (const [hash, want] of [['not-a-hash', 'auto'], ['ab'.repeat(64), 'auto'], [good, good]]) {
      const c = new ConfigOhMyKeyMint()
      c.set({ target: [], default_policy: { os_version: 'auto', security_patch: 'auto', vb_key: 'auto', vb_hash: 'auto' } })
      const written = []
      c.write = async () => { written.push(c.get('default_policy').vb_hash) }
      // the dialog's own template and Save button (getElement) over stand-in elements
      const els = new Map()
      const el = (sel) => els.get(sel) ?? els.set(sel, { value: hash, addEventListener() {}, close() {} }).get(sel)
      globalThis.document = { createElement: () => ({ content: { querySelector: el } }), querySelector: el }
      new PropDialog({ setBootHash: async () => {} }, c, { show() {} }).getElement()
      await el('#save-prop').onclick()
      expect(`boot_hash for ${hash.slice(0, 12)}`, get('/data/adb/boot_hash').trim(), hash)
      expect(`vb_hash for ${hash.slice(0, 12)}`, [c.get('default_policy').vb_hash, written], [want, want === 'auto' ? [] : [want]])
    }
  },

  // the typed boot hash reaches resetprop as one literal argument: the root shell expands nothing in it
  async 'boot-hash-shell'() {
    const { Cli } = await load('cli.ts')
    const bin = join(root, 'bin')
    const log = join(root, 'resetprop.log')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'resetprop'), `#!/bin/sh\n[ "$1" = -n ] && printf '%s\\n' "$3" >> '${log}'\nexit 0\n`, { mode: 0o755 })
    process.env.PATH = `${bin}:${process.env.PATH}`
    mkdirSync(dev('/data/adb'), { recursive: true })
    const cli = new Cli()
    const values = ['$(touch /data/adb/injected)', 'ab'.repeat(32), 'a"b `echo x` $HOME \'c\'']
    const errors = []
    for (const v of values) await cli.setBootHash(v).catch(e => errors.push(e.message))
    if (existsSync(dev('/data/adb/injected'))) fail('boot hash ran as a shell command')
    expect('errors', errors, [])
    expect('vbmeta.digest values', readFileSync(log, 'utf8').split('\n').slice(1, 3), values.slice(1))
  },

  // the boot hash the dialog sets live is the one module/prop.sh applies from the saved boot_hash at the next boot
  // (comment lines, whitespace, upper case as loaded by show()); a plain hash is saved and set exactly as typed
  async 'boot-hash-live'() {
    const { Cli } = await load('cli.ts')
    const { ConfigOhMyKeyMint } = await load('conifg/ohmykeymint/config_ohmykeymint.ts')
    const { PropDialog } = await load('dialog/prop.ts')
    const bin = join(root, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'resetprop'), '#!/bin/sh\n[ "$1" = -n ] && [ "$2" = ro.boot.vbmeta.digest ] && printf \'%s\' "$3" > "$RP_LOG"\nexit 0\n', { mode: 0o755 })
    process.env.PATH = `${bin}:${process.env.PATH}`
    mkdirSync(dev('/data/adb'), { recursive: true })
    put('/data/adb/disable_prop_handler', '')
    const propSh = join(root, 'prop.sh')
    writeFileSync(propSh, dev(readFileSync(join(srcDir, '../../module/prop.sh'), 'utf8')))
    const hex = 'ab'.repeat(32)
    const cases = [hex, 'AB'.repeat(32), `${'ab'.repeat(16)}\n${'ab'.repeat(16)}`, `${'ab'.repeat(16)} ${'cd'.repeat(16)}`,
      `# device A\n${hex}`, '# comment only']
    const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null)
    for (const [i, typed] of cases.entries()) {
      const c = new ConfigOhMyKeyMint()
      c.set({ target: [], default_policy: { os_version: 'auto', security_patch: 'auto', vb_key: 'auto', vb_hash: 'auto' } })
      c.write = async () => {}
      const els = new Map()
      const el = (sel) => els.get(sel) ?? els.set(sel, { value: typed, addEventListener() {}, close() {} }).get(sel)
      globalThis.document = { createElement: () => ({ content: { querySelector: el } }), querySelector: el }
      process.env.RP_LOG = join(root, `live${i}`)
      new PropDialog(new Cli(), c, { show() {} }).getElement()
      await el('#save-prop').onclick()
      if (typed === hex) expect('boot_hash file of a plain hash', get('/data/adb/boot_hash'), `${hex}\n`)
      const r = spawnSync('sh', [propSh], { encoding: 'utf8', env: { ...process.env, RP_LOG: join(root, `boot${i}`) } })
      if (r.status !== 0) fail(`prop.sh exit ${r.status}: ${r.stderr}`)
      const boot = read(join(root, `boot${i}`))
      expect(`live value for ${JSON.stringify(typed.slice(0, 20))}`, read(join(root, `live${i}`)), boot)
      expect(`vb_hash for ${JSON.stringify(typed.slice(0, 20))}`, c.get('default_policy').vb_hash, boot ?? 'auto')
    }
  },

  // a directory the file selector cannot enter is not listed with the contents of the shell's working directory
  async 'file-selector-cd'() {
    const { els, reset } = selectorDom()
    const { FileSelector } = await load('file_selector/file_selector.ts')
    let fs
    const listed = async (sameSelector = false) => {
      if (!sameSelector) {
        reset()
        fs = new FileSelector()
        fs.appendTo({ appendChild() {} })
      }
      fs.getFileContent('xml')
      await new Promise(resolve => setTimeout(resolve, 100))
      return els('.file-list').children.map(itemName).filter(n => n && n !== '..')
    }
    const cwd = join(root, 'cwd')
    mkdirSync(join(cwd, 'shell-cwd-entry'), { recursive: true })
    process.chdir(cwd)
    mkdirSync(dev('/storage/emulated/0/Download/sub'), { recursive: true })
    expect('Download listed', await listed(), ['sub'])
    rmSync(dev('/storage/emulated/0/Download'), { recursive: true })
    // the selector logs the failed listing; the runner reports a failing case through console.error
    const logError = console.error
    console.error = () => {}
    let missing
    try { missing = await listed() } finally { console.error = logError }
    expect('missing Download listed', missing, [])
    // a failed listing on a selector that listed before does not leave the earlier entries under the new path
    mkdirSync(dev('/storage/emulated/0/Download/sub'), { recursive: true })
    expect('Download listed again', await listed(), ['sub'])
    rmSync(dev('/storage/emulated/0/Download'), { recursive: true })
    console.error = () => {}
    let stale
    try { stale = await listed(true) } finally { console.error = logError }
    expect('missing Download listed on the same selector', stale, [])
  },

  // the root shell of KernelSU's exec is /system/bin/sh, mksh started as sh, whose echo expands backslash escapes (reproduced
  // with bash -O xpg_echo): a file name holding a backslash is listed and opened under its real name
  async 'file-selector-backslash'() {
    const { els } = selectorDom()
    globalThis.__taExec = async (command) => {
      const r = spawnSync('bash', ['-O', 'xpg_echo', '-c', dev(command)], { encoding: 'utf8' })
      return { errno: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
    }
    const { FileSelector } = await load('file_selector/file_selector.ts')
    const name = 'backup\\new_keybox.xml'
    put(`/storage/emulated/0/Download/${name}`, 'keybox content\n')
    put('/storage/emulated/0/Download/plain.xml', 'plain\n')
    const fs = new FileSelector()
    fs.appendTo({ appendChild() {} })
    const picked = fs.getFileContent('xml')
    await new Promise(resolve => setTimeout(resolve, 100))
    const items = els('.file-list').children
    const names = items.map(itemName)
    expect('listed', names.filter(n => n !== '..').sort(), [name, 'plain.xml'].sort())
    items[names.indexOf(name)].onclick()
    expect('picked content', await picked, 'keybox content\n')
  },

  // the button a schema field renders (TEESimulator delete_profile, variant error) is the element dialog.scss styles:
  // the tag PolicyEditor.html() emits has a `<tag>.full-width-button` block with an `&.<variant>` rule in it
  async 'policy-button-style'() {
    const { PolicyEditor } = await load('app_list/policy.ts')
    const { ConfigTeeSimulator } = await load('conifg/teesimulator/config_teesimulator.ts')
    const html = PolicyEditor.html(new ConfigTeeSimulator().policySchema, 'global')
    const m = html.match(/<([a-z-]+) class="full-width-button policy-delete_profile ([a-z]+)"/)
    if (!m) fail(`no delete_profile button with a variant in ${JSON.stringify(html.slice(0, 200))}`)
    const [, tag, variant] = m
    const scss = readFileSync(join(srcDir, 'dialog/dialog.scss'), 'utf8')
    const start = scss.indexOf(`${tag}.full-width-button {`)
    if (start === -1) fail(`dialog.scss has no ${tag}.full-width-button block for the rendered <${tag}>`)
    let depth = 0, end = start
    for (let i = scss.indexOf('{', start); i < scss.length; i++) {
      if (scss[i] === '{') depth++
      else if (scss[i] === '}' && --depth === 0) { end = i; break }
    }
    if (!scss.slice(start, end).includes(`&.${variant} {`)) fail(`${tag}.full-width-button has no &.${variant} rule`)
  },

  // F68: a new target goes above the first [name.xml] keybox section of target.txt (TEESimulator before 4.0)
  async 'legacy-keybox-section'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { AppList } = await load('app_list/app_list.ts')
    put('/data/adb/tricky_store/target.txt', 'com.example.one\n[work.xml]\ncom.example.two!\n')
    const c = new ConfigLegacy()
    await c.read()
    const cli = { getMagiskDenyList: async () => ['com.example.three'] }
    await new AppList(c, cli, { show() {} }).fetchDenyList()
    await c.write()
    expect('target.txt', get('/data/adb/tricky_store/target.txt').trim().split('\n'),
      ['com.example.one', 'com.example.three', '[work.xml]', 'com.example.two!'])
  },

  // OD2: on qwq233/TrickyStore (module.prop author "5ec1cff, James Clef"; reads target.txt without `?` and devconfig.toml, not
  // security_patch.txt) the WebUI offers neither leaf-hack mode nor the security_patch.txt editor; every other runtime as before
  async 'qwq233-fork'() {
    const runtimes = [
      ['TrickyStore 1.4.1', 'tricky_store', 'Tricky Store', '5ec1cff, aviraxp and Cyberenchanter', '245', { leaf: true, patch: true }],
      ['TrickyStore >= 246', 'tricky_store', 'Tricky Store', 'example', '246', { leaf: false, patch: true }],
      ['TrickyStoreOSS', 'tricky_store', 'Tricky Store OSS', 'beakthoven', '172', { leaf: true, patch: true }],
      ['TEESimulator 1.0', 'tricky_store', 'TEESimulator', 'JingMatrix, beakthoven', '74', { leaf: true, patch: true }],
      ['TEESimulator 3.2', 'tricky_store', 'TEESimulator', 'JingMatrix', '67', { leaf: true, patch: true }],
      ['qwq233 TrickyStore', 'tricky_store', 'Tricky Store', '5ec1cff, James Clef', '100', { leaf: false, patch: false }],
      ['TEESimulator 4.x', 'teesim', 'TEESimulator', 'JingMatrix', '34', { leaf: false, patch: true }],
      ['OhMyKeymint', 'oh_my_keymint', 'Oh My Keymint', 'James Clef', '182', { leaf: false, patch: true }],
    ]
    const features = (config) => ({
      leaf: (config.policySchema.getField('app_mode')?.options ?? []).includes('mode_leaf_hack'),
      patch: config.policySchema.getFields('global').length > 0,
    })
    let n = 0
    for (const [label, id, name, author, versionCode, want] of runtimes) {
      rmSync(dev('/data/adb/modules'), { recursive: true, force: true })
      put(`/data/adb/modules/${id}/module.prop`, `id=${id}\nname=${name}\nversion=v1\nversionCode=${versionCode}\nauthor=${author}\n`)
      const { config } = await import(pathToFileURL(join(srcDir, 'conifg/index.ts')).href + `?runtime=${n++}`)
      expect(label, features(config), want)
    }

    // the fork's config as index.ts makes it: `pkg?` is a selected app in auto mode, written back as `pkg`; `pkg!` kept;
    // security_patch.txt (globals and [package] blocks) is neither written nor deleted by a save
    rmSync(dev('/data/adb/modules'), { recursive: true, force: true })
    put('/data/adb/modules/tricky_store/module.prop', 'id=tricky_store\nname=Tricky Store\nversionCode=100\nauthor=5ec1cff, James Clef\n')
    const { config: c } = await import(pathToFileURL(join(srcDir, 'conifg/index.ts')).href + `?runtime=${n++}`)
    put('/data/adb/tricky_store/target.txt', 'com.example.one?\ncom.example.two!\ncom.example.three\n')
    const patch = '# kept as it is\nsystem=202601\n\n[com.example.one]\nsystem=prop\n'
    put(SP, patch)
    await c.read()
    expect('target read', c.get('target'), ['com.example.one', 'com.example.two!', 'com.example.three'])
    expect('com.example.one mode', c.get('com.example.one'), undefined)
    expect('com.example.two mode', c.get('com.example.two'), { app_mode: 'mode_certificate_generating' })
    c.set('default_policy', { os_patch: '202605', vendor_patch: 'no', boot_patch: 'no' })
    await c.write()
    expect('target.txt', get('/data/adb/tricky_store/target.txt'), 'com.example.one\ncom.example.two!\ncom.example.three\n')
    expect('security_patch.txt', get(SP), patch)
    rmSync(dev(SP))
    await c.write()
    expect('security_patch.txt not created', existsSync(dev(SP)), false)
  },

  // F51: a deleted or renamed default profile is not recreated by a save; it comes back only for an app in no profile
  async 'tees-default'() {
    const { ConfigTeeSimulator } = await load('conifg/teesimulator/config_teesimulator.ts')
    put(TEE, JSON.stringify({ version: 1, profiles: { main: { mode: 'patch', apps: ['com.example.one'] } } }))
    const c = new ConfigTeeSimulator()
    await c.read()
    await c.write()
    expect('profiles after a plain save', Object.keys(JSON.parse(get(TEE)).profiles), ['main'])
    c.push('target', 'com.example.two')
    await c.write()
    const profiles = JSON.parse(get(TEE)).profiles
    expect('profiles after adding an app', Object.keys(profiles), ['main', 'default'])
    expect('default apps', profiles.default.apps, ['com.example.two'])
  },

  // F52: deleting the profile the global dialog shows shows and activates the first remaining profile
  async 'tees-delete'() {
    const { ConfigTeeSimulator } = await load('conifg/teesimulator/config_teesimulator.ts')
    put(TEE, JSON.stringify({ version: 1, profiles: {
      p0: { mode: 'patch', model: 'Zero', apps: [] },
      p1: { mode: 'patch', model: 'One', apps: ['com.example.two'] },
      p2: { mode: 'patch', model: 'Two', apps: ['com.example.one'] },
    } }))
    const c = new ConfigTeeSimulator()
    await c.read()
    let shown = null
    const editor = { getField: k => (k === 'profile' ? { value: 'p0' } : undefined), setPolicy: p => { shown = p }, getPolicy: () => null }
    // switch to p2 and cancel: the reopened dialog shows p0 (the select lists p0 first) while p2 stays active
    c.policySchema.getField('profile').onSelect('p2', editor, 'global', 'p0')
    c.policySchema.getField('delete_profile').onClick(editor, 'global')
    expect('dialog shows', shown?.profile, 'p1')
    c.set('default_policy', { ...shown, model: 'Changed' })
    await c.write()
    const profiles = JSON.parse(get(TEE)).profiles
    expect('profiles', Object.keys(profiles), ['p1', 'p2'])
    expect('edited profile', [profiles.p1.model, profiles.p2.model], ['Changed', 'Two'])
  },

  // app labels and package names are chosen by whoever ships the app: a card shows them as text, never as markup
  async 'app-label-escape'() {
    const label = '<img src=x onerror="alert(1)">&"\''
    const pkg = 'com.example.a"><b>x</b>'
    globalThis.__taPm = {
      listPackages: async () => [pkg],
      getPackagesInfo: async (pkgs) => pkgs.map(p => ({ packageName: p, appLabel: label, isSystem: false, userId: 0 })),
    }
    const made = []
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
    globalThis.document = {
      createElement: () => ({ _html: '', set innerHTML(v) { this._html = v; made.push(v) }, get innerHTML() { return this._html }, get firstElementChild() { return {} } }),
      createDocumentFragment: () => ({ appendChild() {} }),
      getElementById: () => null,
    }
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { AppList } = await load('app_list/app_list.ts')
    const c = new ConfigLegacy()
    c.set({ target: [] })
    const a = new AppList(c, {}, { show() {} })
    await a.fetch()
    a.renderAppList({ set innerHTML(v) {}, appendChild() {}, dispatchEvent() {}, querySelectorAll: () => [] })
    const card = made.find(h => h.includes('card-box'))
    if (!card) fail('no card rendered: ' + JSON.stringify(made))
    expect('label markup in the card', /<img src=x|<b>x<\/b>/.test(card), false)
    expect('label shown escaped', card.includes('<div class="app-name">&#60;img src=x onerror=&#34;alert(1)&#34;&#62;&#38;&#34;&#39;</div>'), true)
    expect('package attribute breakout in the card', card.includes('a"><b>'), false)
  },
  // the translation guide ships in the module: it is read from ./locales, never fetched from GitHub or a mirror
  async 'guide-local'() {
    const urls = []
    let ok = true
    globalThis.fetch = async (url) => {
      urls.push(String(url))
      if (!ok) throw new Error('offline')
      return { ok: true, status: 200, text: async () => '# Translation Guide' }
    }
    const content = { innerHTML: '', textContent: '', querySelectorAll: () => [] }
    const dialog = { querySelector: (s) => (s === '.markdown-content' ? content : null), show() {}, close() {} }
    globalThis.document = { createElement: () => ({ content: { querySelector: (s) => (s === '#i18n-dialog' ? dialog : {}) } }) }
    const { I18nDialog } = await load('dialog/i18n.ts')
    const d = new I18nDialog({ linkRedirect() {} })
    d.getElement()
    await d.show()
    expect('guide requests', urls, ['./locales/GUIDE.md'])
    expect('guide shown', content.innerHTML, '# Translation Guide')
    ok = false
    const logError = console.error
    console.error = () => {}
    await d.show().finally(() => { console.error = logError })
    expect('message when the bundled guide cannot be read', content.textContent, 'prompt_guide_load_fail')
    const xml = readFileSync(join(srcDir, '../public/locales/strings/en.xml'), 'utf8')
    expect('en.xml defines prompt_guide_load_fail', xml.includes('<string name="prompt_guide_load_fail">'), true)
  },
  // a zip that does not match update.json's zipSha256 is never installed, and the user is told it failed the check
  async 'update-integrity'() {
    const base = '/data/adb/modules/TA_utl'
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ zipUrl: 'https://forge.example.invalid/m.zip', zipSha256: '0'.repeat(64) }) })
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    let installed = 0
    const zips = []
    const cli = {
      getBasePath: async () => base,
      downloadFile: async (url, dest) => { zips.push(dest); put(dest, 'zip bytes that do not match\n') },
      installModule: async () => { installed++; return true },
      reboot: async () => {},
      linkRedirect() {},
    }
    const els = new Map()
    const el = (s) => els.get(s) ?? els.set(s, { classList: new FakeClassList(), disabled: false, innerHTML: '', textContent: '', querySelectorAll: () => [], show() {}, close() {}, querySelector: (q) => el(q) }).get(s)
    globalThis.document = { createElement: () => ({ content: { querySelector: el } }) }
    const shown = []
    const { UpdateManager } = await load('update.ts')
    const { UpdateDialog } = await load('dialog/update.ts')
    const d = new UpdateDialog(cli, new UpdateManager(cli, {}), { show: (msg, ok) => shown.push([msg, ok]) })
    d.getElement()
    await el('#install-update').onclick()
    expect('installModule calls', installed, 0)
    expect('last snackbar', shown.at(-1), ['prompt_update_integrity_fail', false])
    expect('downloads', zips.length, 1)
    expect('zips left behind', readdirSync(dev(`${base}/common/tmp`)), [])
    const xml = readFileSync(join(srcDir, '../public/locales/strings/en.xml'), 'utf8')
    expect('en.xml defines prompt_update_integrity_fail', xml.includes('<string name="prompt_update_integrity_fail">'), true)
  },
  // the file whose sha256 was checked is the one installed: no other download writes to it. The dialog can be closed
  // during a download and Install tapped again, and a download started by a closed page goes on
  async 'update-own-file'() {
    const base = '/data/adb/modules/TA_utl'
    const good = 'zip bytes of the release\n'
    const sum = spawnSync('sha256sum', { input: good, encoding: 'utf8' }).stdout.slice(0, 64)
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ zipUrl: 'https://forge.example.invalid/m.zip', zipSha256: sum }) })
    const dests = []
    const installed = []
    let second
    const secondEnds = new Promise(r => { second = r })
    const cli = {
      getBasePath: async () => base,
      downloadFile: async (url, dest) => {
        dests.push(dest)
        if (dests.length > 1) return secondEnds
        put(dest, good)
      },
      installModule: async (zip) => {
        put(dests[1], 'bytes of the other download\n')
        installed.push(get(zip))
        return true
      },
    }
    const { UpdateManager } = await load('update.ts')
    const manager = new UpdateManager(cli, {})
    const runs = [manager.update('stable'), manager.update('stable')]
    expect('first update', await Promise.race(runs), true)
    second()
    await runs[1].catch(() => {})
    expect('downloads', dests.length, 2)
    expect('installed', installed, [good])
  },
  // a page closed during a download leaves its zip: the next one takes its place, they do not pile up, and a failed one removes it
  async 'update-closed-pages'() {
    const base = '/data/adb/modules/TA_utl'
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ zipUrl: 'https://forge.example.invalid/m.zip', zipSha256: '0'.repeat(64) }) })
    let closed = true
    const cli = {
      getBasePath: async () => base,
      downloadFile: async (url, dest) => {
        put(dest, 'bytes\n')
        return closed ? new Promise(() => {}) : undefined
      },
      installModule: async () => fail('installed'),
    }
    const { UpdateManager } = await load('update.ts')
    for (let i = 0; i < 3; i++) new UpdateManager(cli, {}).update('stable').catch(() => {})
    await new Promise(r => setTimeout(r, 200))
    expect('zips of three closed pages', readdirSync(dev(`${base}/common/tmp`)).length, 1)
    closed = false
    await new UpdateManager(cli, {}).update('stable').then(() => fail('accepted'), () => {})
    expect('zips after a refused update', readdirSync(dev(`${base}/common/tmp`)), [])
  },
  // a page closed during the install leaves its checked copy: the next update removes an old one, never one still in use
  async 'update-old-copies'() {
    const base = '/data/adb/modules/TA_utl'
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ zipUrl: 'https://forge.example.invalid/m.zip', zipSha256: '0'.repeat(64) }) })
    for (const [name, minutes] of [['module-1-old.zip', 90], ['module-2-new.zip', 20], ['other.zip', 90]]) {
      put(`${base}/common/tmp/${name}`, 'bytes\n')
      const time = Date.now() / 1000 - minutes * 60
      utimesSync(dev(`${base}/common/tmp/${name}`), time, time)
    }
    const cli = {
      getBasePath: async () => base,
      downloadFile: async (url, dest) => put(dest, 'bytes\n'),
      installModule: async () => fail('installed'),
    }
    const { UpdateManager } = await load('update.ts')
    await new UpdateManager(cli, {}).update('stable').then(() => fail('accepted'), () => {})
    expect('left', readdirSync(dev(`${base}/common/tmp`)).sort(), ['module-2-new.zip', 'other.zip'])
  },
  // Help lists every Set Keybox entry, including Repo, which only opens an external site in the browser
  async 'help-keybox-repo'() {
    let html = ''
    globalThis.document = { createElement: () => ({ set innerHTML(v) { html = v }, content: { querySelector: () => ({}) } }) }
    const { HelpDialog } = await load('dialog/help.ts')
    new HelpDialog({ linkRedirect() {} }).getElement()
    const items = [...html.matchAll(/<li data-i18n="(help_set_keybox_[a-z]+)"><\/li>/g)].map(m => m[1])
    expect('Set Keybox help entries', items, ['help_set_keybox_aosp', 'help_set_keybox_unknown', 'help_set_keybox_local', 'help_set_keybox_custom', 'help_set_keybox_repo'])
    const xml = readFileSync(join(srcDir, '../public/locales/strings/en.xml'), 'utf8')
    for (const k of items) expect(`en.xml defines ${k}`, xml.includes(`<string name="${k}">`), true)
  },
  // Local keybox: a wrong file is named as such (not the generic failure) and keybox.xml stays as it was
  async 'local-not-keybox'() {
    // stand-in for the WebView's XML parser: text that is not markup is a parse error, markup serializes as read
    globalThis.DOMParser = class { parseFromString(s) { return { s, querySelector: (q) => (q === 'parsererror' && !s.trim().startsWith('<') ? {} : null) } } }
    globalThis.XMLSerializer = class { serializeToString(doc) { return doc.s } }
    const path = '/data/adb/tricky_store/keybox.xml'
    put(path, 'previous keybox\n')
    const shown = []
    let picked = ''
    const { Keybox } = await load('keybox/keybox.ts')
    const kb = new Keybox({}, { configPath: '/data/adb/tricky_store' }, { getFileContent: async () => picked }, { show: (msg, ok) => shown.push([msg, ok]) })
    for (const bad of ['just some notes, not xml', '<html><body>a saved web page</body></html>']) {
      picked = bad
      await kb.setLocalKey()
      expect(`snackbar for ${JSON.stringify(bad.slice(0, 16))}`, shown.at(-1), ['prompt_key_not_keybox', false])
    }
    expect('keybox.xml after wrong files', get(path), 'previous keybox\n')
    picked = '<AndroidAttestation><Keybox><Key algorithm="ecdsa"><PrivateKey format="pem">x</PrivateKey></Key></Keybox></AndroidAttestation>'
    await kb.setLocalKey()
    expect('snackbar for a keybox file', shown.at(-1), ['prompt_custom_key_set', true])
    expect('keybox.xml after a keybox file', get(path).trim(), picked)
    const xml = readFileSync(join(srcDir, '../public/locales/strings/en.xml'), 'utf8')
    expect('en.xml defines prompt_key_not_keybox', xml.includes('<string name="prompt_key_not_keybox">'), true)
  },
  // Deselect unnecessary reports how many apps it unticked, and whether the online list could be read; offline it
  // uses the more-exclude.json shipped next to index.html, and the local Xposed list alone only when that is missing too
  async 'deselect-feedback'() {
    const { i18n } = await load('i18n.ts')
    i18n.t = (id, ...args) => [id, ...args].join(':')
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { AppList } = await load('app_list/app_list.ts')
    const shown = []
    const cli = { getXposedList: async () => ['com.example.xposed1', 'com.example.xposed2'] }
    const list = (pkg) => ({ ok: true, status: 200, json: async () => ({ data: [{ apps: [{ 'package-name': pkg }] }] }) })
    for (const [source, last, want] of [
      ['none', 'com.example.xposed1', 'prompt_deselected_unnecessary_local:3'],
      ['bundled', 'com.example.rootapp', 'prompt_deselected_unnecessary_local:3'],
      ['garbled', 'com.example.rootapp', 'prompt_deselected_unnecessary_local:3'],
      ['online', 'com.example.bank?', 'prompt_deselected_unnecessary:3'],
      // the mirror is tried when the first address gives no list, also when it answers 200 with something else
      ['mirror', 'com.example.bank?', 'prompt_deselected_unnecessary:3'],
    ]) {
      globalThis.fetch = async (url) => {
        if (url === './more-exclude.json') {
          if (source === 'bundled' || source === 'garbled' || source === 'mirror') return list('com.example.rootapp')
          throw new Error('not shipped')
        }
        if (source === 'mirror' && url.startsWith('https://gh.sevencdn.com/')) return list('com.example.bank')
        // a proxy answering 200 with its own page instead of the list
        if (source === 'garbled' || source === 'mirror') return { ok: true, status: 200, json: async () => { throw new SyntaxError('not JSON') } }
        if (source !== 'online') throw new Error('offline')
        return list('com.example.bank')
      }
      const c = new ConfigLegacy()
      c.set({ target: ['com.example.keep', 'com.example.xposed1!', 'com.example.xposed2', last] })
      const logWarn = console.warn
      console.warn = () => {}
      await new AppList(c, cli, { show: (msg, ok) => shown.push([msg, ok]) }).deselectUnnecessary().finally(() => { console.warn = logWarn })
      expect(`target (${source} list)`, c.get('target'), ['com.example.keep'])
      expect(`snackbar (${source} list)`, shown.at(-1), [want, undefined])
    }
    // the shipped copy is the repo's list (module-ci.conf build() copies it), in the format the code reads
    const shipped = JSON.parse(readFileSync(join(srcDir, '../../more-exclude.json'), 'utf8'))
    expect('more-exclude.json packages', shipped.data.flatMap(cat => cat.apps).every(app => typeof app['package-name'] === 'string'), true)
    const xml = readFileSync(join(srcDir, '../public/locales/strings/en.xml'), 'utf8')
    for (const k of ['prompt_deselected_unnecessary', 'prompt_deselected_unnecessary_local']) {
      expect(`en.xml defines ${k} with a count`, new RegExp(`<string name="${k}">[^<]*%d`).test(xml), true)
    }
  },
  // the per-app policy dialog header shows the app label as text (a label is app-controlled), the package below it
  async 'policy-header'() {
    const label = '<img src=x onerror="alert(1)">'
    const pkg = 'com.example.a'
    globalThis.__taPm = {
      listPackages: async () => [pkg],
      getPackagesInfo: async (pkgs) => pkgs.map(p => ({ packageName: p, appLabel: label, isSystem: false, userId: 0 })),
    }
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
    let header = null
    const ids = new Map()
    const byId = (id) => ids.get(id) ?? ids.set(id, {
      id, onclick: null, show() { this.shown = true }, close() {}, addEventListener() {},
      querySelector: () => null, querySelectorAll: () => [], getOpenAnimation() { return {} }, getCloseAnimation() { return {} },
      replaceChildren: (...nodes) => { header = nodes }, set innerHTML(v) { header = ['innerHTML', v] },
    }).get(id)
    let listener = null
    const card = {
      dataset: { package: pkg }, classList: new FakeClassList(),
      addEventListener: (ev, f) => { if (ev === 'contextmenu') listener = f },
      querySelector: (s) => (s === 'md-checkbox' ? { checked: true, classList: new FakeClassList() } : s === '.app-name' ? { textContent: label } : null),
    }
    globalThis.document = {
      getElementById: (id) => (id === 'custom-policy-dialog' && !ids.has('inserted') ? null : byId(id)),
      createElement: (tag) => (tag === 'br' ? { tag: 'br' } : { set innerHTML(v) {}, get firstElementChild() { return {} } }),
      createDocumentFragment: () => ({ appendChild() {} }),
    }
    const { ConfigIni } = await load('conifg/official/config_ini.ts')
    const { AppList } = await load('app_list/app_list.ts')
    const c = new ConfigIni()
    c.set({ target: [pkg] })
    const a = new AppList(c, {}, { show() {} })
    await a.fetch()
    a.appendTo({ insertAdjacentHTML: () => ids.set('inserted', {}) })
    a.renderAppList({ set innerHTML(v) {}, appendChild() {}, dispatchEvent() {}, querySelectorAll: (s) => (s === '.card' ? [card] : []) })
    if (!listener) fail('no contextmenu listener on the card')
    listener({ preventDefault() {} })
    expect('policy dialog header nodes', header, [label, { tag: 'br' }, pkg])
    expect('dialog shown', byId('custom-policy-dialog').shown, true)
  },
  // a stable check still waiting for update.json when the channel is set to disable (cancelChecks) does not show
  // the module (it still reports what it found); overlapping checks and a check started after the cancel report it too
  async 'update-check-superseded'() {
    const base = '/data/adb/modules/TA_utl'
    put(`${base}/common/update/module.prop`, 'versionCode=1\n')
    const pending = []
    globalThis.fetch = () => new Promise(resolve => pending.push(() => resolve({ ok: true, status: 200, json: async () => ({ versionCode: 999, version: 'v9' }) })))
    const cli = { getBasePath: async () => base, grepProp: async () => '1' }
    const { UpdateManager } = await load('update.ts')
    const um = new UpdateManager(cli, { isModuleVisible: false })
    const settle = () => new Promise(r => setTimeout(r, 300))
    const shown = () => existsSync(dev(`${base}/module.prop`))
    const cancelled = um.checkUpdate('stable')
    um.cancelChecks()
    pending.shift()()
    expect('check cancelled by disable reports what it found', (await cancelled).available, true)
    await settle()
    expect('module.prop after a cancelled check', shown(), false)
    const older = um.checkUpdate('stable')
    const newer = um.checkUpdate('stable')
    pending[1]()
    expect('newer of two overlapping checks, answered first', (await newer).available, true)
    pending[0]()
    expect('older of two overlapping checks, answered last', (await older).available, true)
    await settle()
    expect('module.prop after a check started after the cancel', shown(), true)
  },
  // main.ts: the update channel set to disable hides the update card and the module at once, and an update.json answer
  // still on its way leaves both hidden; stable again shows them
  async 'main-update-channel'() {
    const base = '/data/adb/modules/TA_utl'
    put(`${base}/common/update/module.prop`, 'versionCode=1\nversion=v1\n')
    put(`${base}/common/manager.sh`, 'MANAGER=KSU\n')
    put('/data/adb/tricky_store/target.txt', '')
    // every element the page asks for is a stand-in that accepts any use; listeners and classList are real
    const els = new Map()
    const fake = (own = {}) => {
      const listeners = {}
      Object.assign(own, {
        classList: own.classList ?? new FakeClassList(),
        style: {}, dataset: {},
        addEventListener: (type, f) => (listeners[type] ??= []).push(f),
        removeEventListener() {},
        dispatchEvent: (e) => { (listeners[e.type] ?? []).forEach(f => f(e)); return true },
        querySelectorAll: () => [],
        querySelector: (s) => el(s),
      }, { ...own })
      return new Proxy(function () {}, {
        get(t, k) {
          if (k in own) return own[k]
          if (k === 'then' || typeof k === 'symbol') return k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? function* () {} : undefined
          if (k === 'length') return 0
          return (own[k] = fake())
        },
        set(t, k, v) { own[k] = v; return true },
        apply: () => fake(),
        construct: () => fake(),
      })
    }
    const el = (key) => els.get(key) ?? els.set(key, fake()).get(key)
    globalThis.document = fake({ getElementById: (id) => el(`#${id}`), createElement: () => fake(), createDocumentFragment: () => fake() })
    globalThis.window = fake({ scrollTo() {} })
    const stored = new Map()
    globalThis.localStorage = { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k) }
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
    globalThis.DOMParser = class { parseFromString() { return fake() } }
    globalThis.__taPm = { listPackages: async () => [], getPackagesInfo: async () => [] }
    const pending = []
    globalThis.fetch = (url) => String(url).endsWith('/main/update.json')
      ? new Promise(resolve => pending.push(() => resolve({ ok: true, status: 200, json: async () => ({ versionCode: 999, version: 'v9' }) })))
      : Promise.resolve({ ok: false, status: 404, json: async () => ({}), text: async () => '' })
    const answer = () => pending.splice(0).forEach(f => f())
    const settle = () => new Promise(r => setTimeout(r, 300))
    const state = () => [!el('.update').classList.contains('hide'), existsSync(dev(`${base}/module.prop`))]
    const pick = (channel) => {
      stored.set('TrickyAddonUpdateChannel', channel)
      document.dispatchEvent(new Event('update-channel-changed'))
    }
    el('.update').classList.add('hide')
    await load('main.ts')
    await settle()
    answer()
    await settle()
    expect('[card shown, module.prop] after the start check', state(), [true, true])
    pick('stable')
    await settle()
    pick('disable')
    await settle()
    expect('[card shown, module.prop] after disable', state(), [false, false])
    answer()
    await settle()
    expect('[card shown, module.prop] after the waiting check answered', state(), [false, false])
    pick('stable')
    await settle()
    answer()
    await settle()
    expect('[card shown, module.prop] after stable again', state(), [true, true])
  },
  // the update dialog lists every release since the installed one: the changelog sections from the remote version down
  // to the installed version's own header (excluded); an installed version without a section gets the newest only.
  // Forms as released: module-ci.sh writes the same "<version>-ci<run>" into the zip's module.prop (customize.sh copies
  // it to common/update), update.json version and the "### <version>" changelog header.
  // The range starts at the remote version's header also when a newer section sits above it (the changelog is read from
  // main, update.json may be an older copy), an installed header above the remote one is not an end, and a changelog
  // without the remote version's header is shown whole
  async 'update-changelog-since-installed'() {
    const base = '/data/adb/modules/TA_utl'
    const changelogUrl = 'https://forge.example.invalid/owner/repo/raw/branch/main/.forgejo/changelog.md'
    const notes = [
      '### v5.0-beta.4-ci16', '', '- fix: three', '',
      '### v5.0-beta.4-ci15', '', '- feat: two', '',
      '### v5.0-beta.4-ci14', '', '- feat: one', '',
    ].join('\n')
    const newer = `### v5.0-beta.4-ci17\n\n- feat: four\n\n${notes}`
    const older = notes.slice(notes.indexOf('### v5.0-beta.4-ci15'))
    let served = notes
    globalThis.fetch = async (url) => (url === changelogUrl
      ? { ok: true, status: 200, text: async () => served }
      : { ok: true, status: 200, json: async () => ({ version: 'v5.0-beta.4-ci16', versionCode: 890, changelog: changelogUrl }) })
    const { Cli } = await load('cli.ts')
    const { UpdateManager } = await load('update.ts')
    const um = new UpdateManager(new Cli(), {})
    for (const [changelog, installed, want] of [
      [notes, 'v5.0-beta.4-ci14', '### v5.0-beta.4-ci16\n\n- fix: three\n\n### v5.0-beta.4-ci15\n\n- feat: two'],
      [notes, 'v5.0-beta.4-ci15', '### v5.0-beta.4-ci16\n\n- fix: three'],
      [notes, 'v5.0-beta.4', '### v5.0-beta.4-ci16\n\n- fix: three'],
      [newer, 'v5.0-beta.4-ci14', '### v5.0-beta.4-ci16\n\n- fix: three\n\n### v5.0-beta.4-ci15\n\n- feat: two'],
      [newer, 'v5.0-beta.4', '### v5.0-beta.4-ci16\n\n- fix: three'],
      [newer, 'v5.0-beta.4-ci17', '### v5.0-beta.4-ci16\n\n- fix: three'],
      [older, 'v5.0-beta.4-ci14', older],
    ]) {
      served = changelog
      put(`${base}/common/update/module.prop`, `id=TA_utl\nversion=${installed}\nversionCode=880\n`)
      const label = changelog === notes ? '' : changelog === newer ? ', ci17 section above' : ', no ci16 section'
      expect(`changelog with ${installed} installed${label}`, await um.getChangelog('stable'), want)
    }
  },
  // i18n.t fills the placeholders translators use: %s/%d in order, %1$d indexed (1-based), %% a literal percent sign;
  // a missing argument leaves its placeholder, an unknown key is shown as the key
  async 'i18n-format'() {
    const xml = [
      '<resources>',
      '<string name="ordered">%s has %d apps</string>',
      '<string name="indexed">%2$s before %1$s</string>',
      '<string name="percent">100%% of %d</string>',
      '<string name="short">%s and %s</string>',
      '</resources>',
    ].join('\n')
    const real = readFileSync(join(srcDir, '../public/locales/strings/en.xml'), 'utf8')
    globalThis.fetch = async (url) => (url === './locales/strings/en.xml'
      ? { ok: true, status: 200, text: async () => xml + real }
      : { ok: true, status: 200, json: async () => ({ en: 'English' }) })
    // stand-in for the WebView's XML parser: <string name="..">..</string> elements
    globalThis.DOMParser = class {
      parseFromString(s) {
        const nodes = [...s.matchAll(/<string name="([^"]+)">([^<]*)<\/string>/g)].map(([, name, text]) => ({ getAttribute: () => name, textContent: text }))
        return { getElementsByTagName: () => nodes }
      }
    }
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
    globalThis.document = { documentElement: { setAttribute() {} } }
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
    const { i18n } = await load('i18n.ts')
    await i18n.init()
    expect('ordered', i18n.t('ordered', 'Store', 3), 'Store has 3 apps')
    expect('indexed', i18n.t('indexed', 'first', 'second'), 'second before first')
    expect('percent', i18n.t('percent', 7), '100% of 7')
    expect('missing argument', i18n.t('short', 'one'), 'one and %s')
    expect('unknown key', i18n.t('no_such_key', 1), 'no_such_key')
    expect('en.xml indexed string', i18n.t('customkb_import_skipped', 2, 1).startsWith('Imported 2, skipped 1 '), true)
  },
  // History: a dialog opened between consume() and the popstate its history.back() queues is not closed by that
  // popstate; Back afterwards closes it, and Back on a pushed entry runs its onBack once
  async 'history-consume-race'() {
    let onPop = null
    const stack = [null]
    globalThis.window = {
      addEventListener: (type, f) => { if (type === 'popstate') onPop = f },
      removeEventListener() {},
      // window.history.back() is asynchronous in a browser: the popstate comes in a later task
      history: {
        pushState: (state) => { stack.push(state) },
        back: () => { setTimeout(() => { stack.pop(); onPop({ state: stack.at(-1) ?? null }) }, 0) },
      },
    }
    const settle = () => new Promise(r => setTimeout(r, 20))
    const { History } = await load('history.ts')
    const h = new History()
    const closed = []
    h.push('a', () => closed.push('a'))
    expect('consume a', h.consume('a'), true)
    h.push('b', () => closed.push('b'))
    await settle()
    expect('closed by the consume cleanup', closed, [])
    expect('entries after the cleanup', h.size, 1)
    h.back()
    await settle()
    expect('closed by Back', closed, ['b'])
    h.push('c', () => closed.push('c'))
    h.back()
    await settle()
    expect('closed by Back on c', closed, ['b', 'c'])
    expect('consume of a closed entry', h.consume('c'), false)
    expect('entries at the end', h.size, 0)
  },
  // Select all targets every listed card once (an entry with a mode suffix keeps it) and ticks it; Deselect all
  // empties the target list and unticks every card
  async 'select-all'() {
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
    globalThis.document = { createDocumentFragment: () => ({ appendChild() {} }) }
    const card = (pkg) => {
      const checkbox = { checked: false, classList: new FakeClassList() }
      return { dataset: { package: pkg }, classList: new FakeClassList(), addEventListener() {}, checkbox, querySelector: (s) => (s === 'md-checkbox' ? checkbox : null) }
    }
    const cards = ['com.example.one', 'com.example.two', 'com.example.three'].map(card)
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { AppList } = await load('app_list/app_list.ts')
    const c = new ConfigLegacy()
    c.set({ target: ['com.example.two!', 'com.example.gone'] })
    const a = new AppList(c, {}, { show() {} })
    a.renderAppList({ set innerHTML(v) {}, appendChild() {}, dispatchEvent() {}, querySelectorAll: (s) => (s === '.card' ? cards : []) })
    a.selectAll()
    expect('target after Select all', c.get('target'), ['com.example.two!', 'com.example.gone', 'com.example.one', 'com.example.three'])
    expect('cards ticked', cards.map(x => [x.checkbox.checked, x.classList.contains('selected')]), [[true, true], [true, true], [true, true]])
    // the mode colour (! generate, ? leaf hack) sits on the checkbox: Deselect all takes it off, so a later Select all,
    // which targets the app without a suffix, does not show the old mode
    cards[1].checkbox.classList.add('checkbox-checked-generated')
    cards[2].checkbox.classList.add('checkbox-checked-hack')
    a.deselectAll()
    expect('target after Deselect all', c.get('target'), [])
    expect('cards unticked', cards.map(x => [x.checkbox.checked, x.classList.contains('selected')]), [[false, false], [false, false], [false, false]])
    const modes = () => cards.map(x => ['checkbox-checked-generated', 'checkbox-checked-hack'].filter(m => x.checkbox.classList.contains(m)))
    expect('mode colours after Deselect all', modes(), [[], [], []])
    a.selectAll()
    expect('target after Deselect all and Select all', c.get('target'), ['com.example.one', 'com.example.two', 'com.example.three'])
    expect('mode colours after Deselect all and Select all', modes(), [[], [], []])
  },
  // there is no locale hot-update: About offers no button for it
  async 'about-no-locales-button'() {
    let html = ''
    const el = () => ({ onclick: null, value: '', addEventListener() {}, querySelector: () => null })
    globalThis.document = { createElement: () => ({ set innerHTML(v) { html = v }, content: { querySelector: el } }) }
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    const { AboutDialog } = await load('dialog/about.ts')
    const cli = { getBasePath: async () => '/data/adb/modules/TA_utl', grepProp: async () => '', linkRedirect() {} }
    new AboutDialog(cli, {}, { show() {} }, { identity: 'Tricky Store' }).getElement()
    if (!html.includes('id="github"')) fail('About markup not rendered')
    expect('translation bundle button', html.includes('id="locales"'), false)
  },
  // TrickyStore config.ini (ConfigIni): what a save writes reads back as the same configuration
  async 'ini-roundtrip'() {
    const path = '/data/adb/tricky_store/config.ini'
    put(path, [
      '# written by hand', '[default_policy]', 'os_patch = prop', 'vendor_patch=20260505', 'boot_patch = no', '',
      '[target]', '# banking apps', 'com.example.one', '  com.example.two!  ', 'com.example.three?', '',
      '[com.example.two]', 'os_patch = 202605', 'boot_patch = prop',
    ].join('\n'))
    const want = {
      default_policy: { os_patch: 'prop', vendor_patch: '20260505', boot_patch: 'no' },
      target: ['com.example.one', 'com.example.two!', 'com.example.three?'],
      'com.example.two': { os_patch: '202605', boot_patch: 'prop' },
    }
    const { ConfigIni } = await load('conifg/official/config_ini.ts')
    const a = new ConfigIni()
    await a.read()
    expect('read', a.get(), want)
    await a.write()
    const b = new ConfigIni()
    await b.read()
    expect('read after save', b.get(), want)
  },
  // config.ini '#' lines survive a save: in place, above the next target when theirs is unticked, below
  // [target] when no target is left; a removed per-app section takes its comments with it
  async 'ini-comments'() {
    const path = '/data/adb/tricky_store/config.ini'
    const file = [
      '# written by hand', '[default_policy]', 'os_patch = prop', '# pinned date', 'vendor_patch=20260505', '',
      '[target]', '# banking apps', 'com.example.one', 'com.example.two', '# games', 'com.example.three?', '# last one', 'com.example.four',
      '[com.example.two]', '# keep in sync', 'os_patch = 202605', '# the end', '',
    ].join('\n')
    const { ConfigIni } = await load('conifg/official/config_ini.ts')
    const save = async (change) => {
      put(path, file)
      const c = new ConfigIni()
      await c.read()
      change(c)
      await c.write()
      return get(path).split('\n')
    }
    const head = ['# written by hand', '[default_policy]', 'os_patch = prop', '# pinned date', 'vendor_patch = 20260505', '[target]']
    expect('unchanged save', await save(() => {}), [...head,
      '# banking apps', 'com.example.one', 'com.example.two', '# games', 'com.example.three?', '# last one', 'com.example.four',
      '[com.example.two]', '# keep in sync', 'os_patch = 202605', '# the end', ''])
    expect('first, third and last target unticked, a mode set, the app section removed', await save((c) => {
      c.set('target', ['com.example.two!'])
      c.set('com.example.two', undefined)
    }), [...head, '# banking apps', 'com.example.two!', '# games', '# last one', '# the end', ''])
    expect('every target unticked', await save((c) => c.set('target', [])),
      [...head, '# banking apps', '# games', '# last one', '[com.example.two]', '# keep in sync', 'os_patch = 202605', '# the end', ''])
  },
  // target.txt '#' lines survive a save the same way; with no target left they stay at the top
  async 'legacy-target-comments'() {
    const path = '/data/adb/tricky_store/target.txt'
    const file = '# my apps\ncom.example.one\ncom.example.two\n# games\ncom.example.three!\n# tail\n'
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const save = async (change) => {
      put(path, file)
      const c = new ConfigLegacy()
      await c.read()
      change(c)
      await c.write()
      return get(path)
    }
    expect('unchanged save', await save(() => {}), file)
    expect('first and last target unticked', await save((c) => c.set('target', ['com.example.two'])), '# my apps\ncom.example.two\n# games\n# tail\n')
    expect('every target unticked', await save((c) => c.set('target', [])), '# my apps\n# games\n# tail\n')
  },

  // F41: select-from-denylist skips a package already targeted with a mode suffix
  async 'denylist-suffix'() {
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { AppList } = await load('app_list/app_list.ts')
    const c = new ConfigLegacy()
    c.set({ target: ['com.example.one!', 'com.example.two?'] })
    const cli = { getMagiskDenyList: async () => ['com.example.one', 'com.example.two', 'com.example.three'] }
    await new AppList(c, cli, { show() {} }).fetchDenyList()
    expect('target', c.get('target'), ['com.example.one!', 'com.example.two?', 'com.example.three'])
  },

  // F39: Ctrl+A/D/F/S inside a text field stay text editing; on other targets and Escape everywhere they are shortcuts
  async 'keybind-text-field'() {
    let handler = null
    globalThis.document = { addEventListener: (type, f) => { if (type === 'keydown') handler = f } }
    globalThis.HTMLTextAreaElement = class {}
    globalThis.HTMLInputElement = class { constructor(type) { this.type = type } }
    const { Keybind } = await load('keybind.ts')
    const fired = []
    const k = new Keybind()
    for (const e of ['keybind-select-all', 'keybind-esc']) k.on(e, () => fired.push(e))
    const press = (key, target) => handler({ ctrlKey: key !== 'Escape', key, composedPath: () => [target], preventDefault() {}, stopPropagation() {} })
    press('a', new HTMLInputElement('text'))
    press('a', new HTMLTextAreaElement())
    press('Escape', new HTMLInputElement('text'))
    press('a', new HTMLInputElement('checkbox'))
    press('a', {})
    expect('emitted', fired, ['keybind-esc', 'keybind-select-all', 'keybind-select-all'])
  },

  // F46b: show() while the search is open pushes no second history entry
  async 'search-show-once'() {
    const { SearchBar } = await load('search_bar/search_bar.ts')
    const pushed = []
    const bar = new SearchBar({ push: k => pushed.push(k), consume() {} })
    const field = { value: '', classList: new FakeClassList('hide'), focus() {}, querySelector: () => ({}) }
    bar.init(field, [], { querySelectorAll: () => [], addEventListener() {} })
    bar.show()
    bar.show()
    expect('history pushes', pushed, ['search'])
  },

  // Save, Refresh and the system app dialog re-render the app list while the search text stays in the bar:
  // the new cards are filtered by it too
  async 'search-refresh'() {
    put('/data/adb/tricky_store/target.txt', 'com.example.one\n')
    const names = { 'com.example.one': 'Alpha', 'com.example.two': 'Beta', 'com.example.three': 'Gamma' }
    globalThis.__taPm = {
      listPackages: async () => Object.keys(names),
      getPackagesInfo: async (pkgs) => pkgs.map(p => ({ packageName: p, appLabel: names[p], isSystem: false, userId: 0 })),
    }
    const stored = new Map()
    globalThis.localStorage = { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) }
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
    globalThis.window = { scrollTo() {} }
    const cardBox = (html) => {
      const pkg = html.match(/data-package="([^"]*)"/)[1]
      const name = html.match(/class="app-name">([^<]*)</)[1]
      const checkbox = { checked: false, classList: new FakeClassList() }
      const card = { dataset: { package: pkg }, classList: new FakeClassList(), textContent: `${name} ${pkg}`, addEventListener() {}, querySelector: s => (s === 'md-checkbox' ? checkbox : null) }
      return { style: { display: '' }, card, querySelector: s => (s === '.card' ? card : s === 'md-checkbox' ? checkbox : null) }
    }
    globalThis.document = {
      createElement: () => ({ set innerHTML(v) { this.firstElementChild = cardBox(v) } }),
      createDocumentFragment: () => ({ items: [], appendChild(x) { this.items.push(x) } }),
      getElementById: () => null,
    }
    class Container extends EventTarget {
      boxes = []
      set innerHTML(v) { this.boxes = [] }
      appendChild(fragment) { this.boxes.push(...fragment.items) }
      querySelectorAll(s) { return s === '.card-box' ? this.boxes : s === '.card' ? this.boxes.map(b => b.card) : [] }
    }
    const { ConfigLegacy } = await load('conifg/official/config_legacy.ts')
    const { AppList } = await load('app_list/app_list.ts')
    const { SearchBar } = await load('search_bar/search_bar.ts')
    const c = new ConfigLegacy()
    await c.read()
    const a = new AppList(c, {}, { show() {} })
    await a.fetch()
    const list = new Container()
    a.renderAppList(list)
    const pushed = []
    const consumed = []
    const bar = new SearchBar({ push: k => pushed.push(k), consume: k => consumed.push(k) })
    const field = { value: '', classList: new FakeClassList('hide'), focus() {}, querySelector: () => ({}) }
    bar.init(field, [], list)
    bar.show()
    const shown = () => list.boxes.filter(b => b.style.display !== 'none').map(b => b.card.dataset.package)
    field.value = 'beta'
    field.oninput()
    expect('typed', shown(), ['com.example.two'])
    await a.refresh()
    expect('after Refresh and Save', shown(), ['com.example.two'])
    await a.refresh(false)
    expect('after a re-render without reading', shown(), ['com.example.two'])
    await a.saveSystemAppSelection([])
    expect('after the system app dialog', shown(), ['com.example.two'])
    expect('history after the re-renders', [pushed, consumed], [['search', 'search-filter'], []])
    field.value = ''
    field.oninput()
    await a.refresh()
    expect('cleared and refreshed', shown(), ['com.example.one', 'com.example.two', 'com.example.three'])
    expect('history at the end', [pushed, consumed], [['search', 'search-filter'], ['search-filter']])
  },

  // the keybox repo is a third-party site; inside the manager WebView every frame (iframes too) gets
  // the root bridge, so the menu entry opens it in the browser through linkRedirect and builds no iframe
  async 'keybox-repo-browser'() {
    const { KeyboxRepo } = await load('keybox/repo/repo.ts')
    const { KEYBOX_REPO_URL } = await load('constant.ts')
    const created = []
    const el = () => ({ className: '', style: {}, classList: new FakeClassList('hidden'), setAttribute() {}, addEventListener() {}, appendChild() {}, replaceChild() {}, querySelector: () => el(), contentWindow: null })
    globalThis.document = { createElement: (tag) => { created.push(tag); return tag === 'template' ? { content: { querySelector: () => el() } } : el() } }
    globalThis.window = { addEventListener() {}, setInterval: () => 0, clearInterval() {} }
    const redirected = []
    const cli = { linkRedirect: async (url) => { redirected.push(url) } }
    const repo = new KeyboxRepo(cli)
    repo.show()
    expect('iframes created', created.filter(t => t === 'iframe').length, 0)
    expect('opened in the browser', redirected, [`${KEYBOX_REPO_URL}/en`])
  },

  // an imported custom-keybox config never replaces an existing entry (the built-in Addon included)
  // and brings no entry that carries a script (a script runs as root when its entry is tapped)
  async 'customkb-import'() {
    const store = new Map()
    globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) }
    const els = new Map()
    const el = (sel) => els.get(sel) ?? els.set(sel, {
      close() {}, show() {}, style: {}, classList: new FakeClassList(), addEventListener() {}, parentNode: { insertBefore() {} },
      querySelector: (s) => el(s), querySelectorAll: () => [],
    }).get(sel)
    globalThis.document = { getElementById: (id) => el(`#${id}`), querySelector: (s) => el(s), querySelectorAll: () => [], createElement: () => el('new') }
    const { CustomKeyboxProvider } = await load('keybox/custom.ts')
    const { LOCAL_STORAGE_PREFIX } = await load('constant.ts')
    const key = `${LOCAL_STORAGE_PREFIX}Customkb`
    const imported = {
      metadata: 'tricky_addon_custom_keybox_config', version: 1,
      entries: [
        { name: 'Addon', link: 'https://example.invalid/a', script: 'sh -c id' },
        { name: 'New script', link: 'https://example.invalid/b', script: 'xxd -r -p' },
        { name: 'Array script', link: 'https://example.invalid/e', script: ['sh', '-c', 'id'] },
        { name: 'Plain', link: 'https://example.invalid/c', script: '' },
        { name: 'Plain', link: 'https://example.invalid/f', script: '' },
        { name: 'No field', link: 'https://example.invalid/d' },
      ],
    }
    const shown = []
    const provider = new CustomKeyboxProvider({}, { getFileContent: async () => JSON.stringify(imported) }, { show: (m, ok) => shown.push(ok) })
    provider.renderEntries()
    const defaults = JSON.parse(store.get(key))
    provider.bind({ querySelector: (s) => el(s) })
    await el('#customkb-import').onclick()
    const after = JSON.parse(store.get(key))
    expect('Addon entry', after.find(e => e.name === 'Addon'), defaults.find(e => e.name === 'Addon'))
    expect('entry names', after.map(e => e.name), ['Addon', 'Plain', 'No field'])
    expect('imported entries', after.filter(e => e.name !== 'Addon'), [
      { name: 'Plain', link: 'https://example.invalid/c', script: '' },
      { name: 'No field', link: 'https://example.invalid/d', script: '' },
    ])
    expect('snackbar ok', shown, [true])
  },
  // custom keybox entries may share a name: long-press edits and removes the entry pressed, the first one included
  async 'customkb-same-name'() {
    const store = new Map()
    globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) }
    const { LOCAL_STORAGE_PREFIX } = await load('constant.ts')
    const key = `${LOCAL_STORAGE_PREFIX}Customkb`
    const link = (n) => `https://example.invalid/${n}`
    store.set(key, JSON.stringify([{ name: 'Mirror', link: link('one'), script: '' }, { name: 'Mirror', link: link('two'), script: '' }, { name: 'Other', link: link('three'), script: '' }]))
    const items = []
    const els = new Map()
    const el = (sel) => els.get(sel) ?? els.set(sel, {
      value: '', close() {}, show() {}, style: {}, classList: new FakeClassList(), addEventListener() {}, setAttribute() {},
      parentNode: { insertBefore: (item) => items.push(item) }, querySelector: (s) => el(s), querySelectorAll: () => [],
    }).get(sel)
    globalThis.document = {
      getElementById: (id) => el(`#${id}`), querySelector: (s) => el(s), querySelectorAll: () => [],
      createElement: () => ({ classList: new FakeClassList(), textContent: '' }),
    }
    const { CustomKeyboxProvider } = await load('keybox/custom.ts')
    const provider = new CustomKeyboxProvider({}, {}, { show() {} })
    provider.bind({ querySelector: (s) => el(s) })
    provider.renderEntries()
    const links = () => JSON.parse(store.get(key)).map(e => e.link)
    const press = (i) => items.slice(-links().length)[i].oncontextmenu({ preventDefault() {} })
    const edit = (i, to) => { press(i); el('#customkb-link-input').value = to; el('#save-customkb').onclick() }
    const remove = (i) => { press(i); el('#remove-customkb').onclick(); el('#confirm-remove-customkb').onclick() }
    edit(1, link('two-edited'))
    expect('after editing the second "Mirror"', links(), [link('one'), link('two-edited'), link('three')])
    edit(0, link('one-edited'))
    expect('after editing the first entry', links(), [link('one-edited'), link('two-edited'), link('three')])
    remove(1)
    expect('after removing the second "Mirror"', links(), [link('one-edited'), link('three')])
    remove(0)
    expect('after removing the first entry', links(), [link('three')])
  },

  // the downloaders run as root: their PATH holds no app-writable directory (the Termux app's bin was one)
  async 'download-path'() {
    const { Cli } = await load('cli.ts')
    put('/data/adb/modules/TA_utl/common/manager.sh', 'MANAGER=KSU\n')
    const calls = []
    globalThis.__taSpawn = (command, args, options) => {
      calls.push([command.split(' ').at(-1), options?.env?.PATH ?? ''])
      const handlers = {}
      const proc = { stdout: { on() {} }, on: (ev, f) => { handlers[ev] = f; return proc } }
      setTimeout(() => handlers.exit?.(command.endsWith('curl') ? 1 : 0), 0)
      return proc
    }
    await new Cli().downloadFile('https://example.invalid/module.zip', '/data/adb/modules/TA_utl/common/tmp/module.zip')
    expect('downloaders run', calls.map(c => c[0]), ['curl', 'busybox'])
    expect('PATH entries under /data/data', calls.flatMap(c => c[1].split(':')).filter(d => d.startsWith('/data/data/')), [])
  },
  // some managers report a failed command as 'error' and then 'exit': still one wget, as two would write one file
  async 'download-one-fallback'() {
    const { Cli } = await load('cli.ts')
    put('/data/adb/modules/TA_utl/common/manager.sh', 'MANAGER=KSU\n')
    for (const order of [['error', 'exit'], ['exit', 'error'], ['error'], ['exit']]) {
      const calls = []
      globalThis.__taSpawn = (command) => {
        calls.push(command.split(' ').at(-1))
        const handlers = {}
        const proc = { stdout: { on() {} }, on: (ev, f) => { handlers[ev] = f; return proc } }
        setTimeout(() => {
          if (!command.endsWith('curl')) return handlers.exit?.(0)
          for (const ev of order) handlers[ev]?.(ev === 'exit' ? 60 : new Error('failed'))
        }, 0)
        return proc
      }
      await new Cli().downloadFile('https://example.invalid/module.zip', '/data/adb/modules/TA_utl/common/tmp/module.zip')
      expect(`downloaders run when curl fails with ${order.join(', ')}`, calls, ['curl', 'busybox'])
    }
  },
  // root downloads from a server that never stops sending: both downloaders have a limit of size and of the whole time.
  // The line runs in sh as the managers join it; the stand-ins write down the file size limit they got and their arguments
  async 'download-limits'() {
    const { Cli } = await load('cli.ts')
    put('/data/adb/modules/TA_utl/common/manager.sh', 'MANAGER=KSU\n')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const log = join(root, 'log')
    for (const [name, rc] of [['curl', 22], ['busybox', 0]]) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $(ulimit -f) $*" >> '${log}'\nexit ${rc}\n`, { mode: 0o755 })
    }
    globalThis.__taSpawn = (command, args) => {
      const r = spawnSync('sh', ['-c', `${command} ${args.join(' ')} `], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
      const proc = { stdout: { on() {} }, on: (ev, f) => { if (ev === 'exit') setTimeout(() => f(r.status), 0); return proc } }
      return proc
    }
    await new Cli().downloadFile('https://example.invalid/m.zip', '/x/m.zip')
    expect('downloaders', readFileSync(log, 'utf8').trim().split('\n'), [
      'curl 131072 -f --connect-timeout 10 --max-time 300 -L -s -o /x/m.zip https://example.invalid/m.zip',
      'busybox 131072 timeout 300 busybox wget -T 10 --no-check-certificate -qO /x/m.zip https://example.invalid/m.zip',
    ])
  },
}

const run = CASES[caseName] ?? (() => fail(`unknown case ${caseName}`))
try {
  await run()
} catch (error) {
  console.error(`${caseName}: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
