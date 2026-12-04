// Runs the real webui/src TypeScript modules under host node (built-in type stripping, no npm packages):
// npm imports are replaced by stubs, styles/assets by empty modules, import.meta.env.DEV is false, and the
// kernelsu-alt exec stub runs each command in sh with /data/adb and /storage/emulated/0 moved under a throwaway root.
// Usage: node tests/webui-node.mjs <webui/src dir> <empty scratch dir> <case>   (exit 0 = case passed)
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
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
export function spawn() { throw new Error('spawn is not stubbed') }
export function toast() {}
export const pm = {}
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
    if (linked !== false || builtIn !== true || tees !== true || missing !== false) {
      fail(`linked ${linked} (want false), built-in ${builtIn} (want true), teesim ${tees} (want true), missing ${missing} (want false)`)
    }
  },
}

const run = CASES[caseName] ?? (() => fail(`unknown case ${caseName}`))
try {
  await run()
} catch (error) {
  console.error(`${caseName}: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
