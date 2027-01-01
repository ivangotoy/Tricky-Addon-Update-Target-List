import { exec, spawn } from 'kernelsu-alt'
import { file } from './file'
import { MOD_ID, OMK_MOD_ID, TEES_MOD_ID, TS_MOD_ID } from './constant'
import { isDev } from './utils/dev'

// ksu.spawn hosts (KernelSU, KernelSU Next, WebUI X) join the args into one root shell line without quoting:
// pass only args whose characters reach the command unchanged (no shell metacharacters, globs or braces)
const SPAWN_ARG = /^[A-Za-z0-9._:/@=+,%][A-Za-z0-9._~:/@=+,%-]*$/
const assertSpawnArgs = (args: string[]) => {
  const bad = args.find(arg => !SPAWN_ARG.test(arg))
  if (bad !== undefined) throw new Error(`unsafe spawn argument: ${bad}`)
}

// a server that never stops sending cannot fill /data: no file over 64 MiB (512-byte blocks in mksh and busybox ash).
// The managers run each spawn in a shell of its own, so the limit ends with the download
const SIZE_LIMIT = 'ulimit -f 131072 &&'

export class Cli {
  static #basePathPromise: Promise<string> | null = null
  static #managerPromise: Promise<string> | null = null

  constructor() {
    if (!Cli.#basePathPromise) {
      Cli.#basePathPromise = this.#resolveBasePath()
    }
    if (!Cli.#managerPromise) {
      Cli.#managerPromise = this.#resolveManager()
    }
  }

  async getBasePath(): Promise<string> {
    return Cli.#basePathPromise!
  }

  async getManager(): Promise<string> {
    return Cli.#managerPromise!
  }

  async getManagerPath(): Promise<string> {
    const manager = await this.getManager()
    switch (manager) {
      case 'MAGISK':
        return '/data/adb/magisk'
      case 'KSU':
        return '/data/adb/ksu/bin'
      case 'APATCH':
        return '/data/adb/ap/bin'
      default:
        return '/data/adb/ap/bin:/data/adb/ksu/bin:/data/adb/magisk'
    }
  }

  async #resolveBasePath(): Promise<string> {
    const exists = await file.exist(`/data/adb/modules/.${MOD_ID}`)
    return exists ? `/data/adb/modules/.${MOD_ID}` : `/data/adb/modules/${MOD_ID}`
  }

  async #resolveManager(): Promise<string> {
    const basePath = await this.getBasePath()
    return (await this.grepProp('MANAGER', `${basePath}/common/manager.sh`)) || ''
  }

  async grepProp(key: string, filePath: string): Promise<string | null> {
    const result = await exec(`grep '^${key}=' '${filePath}' | cut -d'=' -f2`)
    return result.errno === 0 ? result.stdout.trim() : null
  }

  async getTrickyStoreInfo(): Promise<Record<string, string>> {
    const ids = [TS_MOD_ID, OMK_MOD_ID, TEES_MOD_ID]
    let raw = ''
    for (const id of ids) {
      try {
        raw = await file.read(`/data/adb/modules/${id}/module.prop`)
        const disabled = await file.exist(`/data/adb/modules/${id}/disable`)
        if (!disabled) break
      } catch {}
    }
    if (!raw) throw new Error('getTrickyStoreInfo failed: module.prop not found')
    const info: Record<string, string> = {}
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx <= 0) continue
      info[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim()
    }
    return info
  }

  async linkRedirect(url: string): Promise<void> {
    if (!/^https?:\/\//.test(url)) return
    const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
    const result = await exec(`am start -a android.intent.action.VIEW -d ${quote(url)}`)
    // dev server only: in a manager window.open can load the page in this WebView, which carries the root bridge
    if (result.errno !== 0 && import.meta.env.DEV) window.open(url, '_blank')
  }

  async transformFile(src: string, dst: string, command: string): Promise<void> {
    const quote = (path: string) => `'${path.replace(/'/g, "'\\''")}'`
    const result = await exec(`umask 077; (${command}) < ${quote(src)} > ${quote(dst)}`)
    if (result.errno !== 0) throw new Error(`transformFile failed (${result.errno}): ${result.stderr}`)
  }

  async getAospKey(): Promise<string> {
    const basePath = await Cli.#basePathPromise
    const { stdout, errno } = await exec(`xxd -r -p ${basePath}/common/.default | base64 -d`)
    if (errno !== 0 || !stdout.trim()) throw new Error('getAospKey failed')
    return stdout
  }

  async downloadFile(url: string, destPath: string): Promise<void> {
    assertSpawnArgs([url, destPath])
    // root runs these: no app-writable directory (such as an app's own bin) in their PATH
    const managerPath = await this.getManagerPath()
    return new Promise((resolve, reject) => {
      const tryCurl = () => {
        const curl = spawn(`${SIZE_LIMIT} curl`, ['-f', '--connect-timeout', '10', '--max-time', '300', '-L', '-s', '-o', destPath, url],
          { env: { PATH: `$PATH:${managerPath}` }})
        curl.on('exit', (code) => {
          if (code === 0) resolve()
          else tryWget()
        })
        curl.on('error', () => tryWget())
      }
      // some managers report a failed command as 'error' and then 'exit': one wget, two would write the same file
      let wgetStarted = false
      const tryWget = () => {
        if (wgetStarted) return
        wgetStarted = true
        const wget = spawn(`${SIZE_LIMIT} busybox`, ['timeout', '300', 'busybox', 'wget', '-T', '10', '--no-check-certificate', '-qO', destPath, url],
          { env: { PATH: `$PATH:${managerPath}` }})
        wget.on('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error(`downloadFile failed: wget exit(${code})`))
        })
        wget.on('error', (err) => reject(new Error(`downloadFile failed: wget error(${err.message})`)))
      }
      tryCurl()
    })
  }

  async installModule(zipPath: string): Promise<boolean> {
    return this.#manageModule('install', zipPath)
  }

  async uninstallModule(modId: string): Promise<boolean> {
    return this.#manageModule('uninstall', modId)
  }

  async #manageModule(option: 'install' | 'uninstall', module: string): Promise<boolean> {
    const basePath = await this.getBasePath()
    const manager = await this.getManager()
    const managerPath = await this.getManagerPath()
    assertSpawnArgs([module])

    if (option == 'uninstall') {
      if (manager == 'APATCH' || manager == 'KSU') await file.copy(`${basePath}/common/update/module.prop`, `${basePath}/module.prop`).catch(() => {})
      else if (manager == 'MAGISK') await file.copy(`${basePath}/common/update`, `/data/adb/modules/${MOD_ID}`).catch(() => {})
    }

    return new Promise((resolve, reject) => {
      let cmd: [string, string[]]

      const cleanup = () => file.delete(`${basePath}/common/tmp`).catch(() => {})

      switch (manager) {
        case 'APATCH':
          cmd = ['apd', ['module', option, module]]
          break
        case 'KSU':
          cmd = ['ksud', ['module', option, module]]
          break
        case 'MAGISK':
          cmd = ['magisk', [`--${option}-module`, module]]
          break
        default:
          if (option == 'uninstall') {
            cmd = ['false', []]
            break
          }
          cleanup().then(() => reject(new Error(`Failed to ${option} module: unknown manager '${manager}'`)))
          return
      }

      let stdout = ''
      const proc = spawn(cmd[0], cmd[1], { env: { PATH: `$PATH:${managerPath}` } })
      proc.stdout.on('data', (chunk: string) => stdout += chunk)
      proc.on('exit', (code: number | null) => {
        if (code === 0) {
          cleanup().then(() => {
            if (stdout.includes('No need to reboot') || stdout.includes('no reboot required')) location.reload()
            resolve(true)
          })
        } else {
          if (option == 'uninstall') {
            file.createFile(`/data/adb/modules/${MOD_ID}/remove`).catch(() => {})
            resolve(true)
          } else {
            cleanup().then(() => reject(new Error(`Failed to ${option} module: exit(${code})`)))
          }
        }
      })
      proc.on('error', (err: Error) => {
        cleanup().then(() => reject(new Error(`Failed to ${option} module: ${err.message}`)))
      })
    })
  }

  async setBootHash(hash: string): Promise<void> {
    const managerPath = await this.getManagerPath()
    // typed text: one single-quoted word, nothing in it is expanded by the root shell
    const quoted = `'${hash.replace(/'/g, "'\\''")}'`
    const result = await exec(`
      resetprop -n ro.boot.vbmeta.digest ${quoted}
      resetprop -c $(resetprop -Z ro.boot.vbmeta.digest) >/dev/null 2>&1 || true
      resetprop -c >/dev/null 2>&1 || true`,
      { env: { PATH: `$PATH:${managerPath}` } })
    if (result.errno !== 0) throw new Error(`setBootHash failed (${result.errno})`)
  }

  async getMagiskDenyList(): Promise<string[]> {
    if (isDev()) {
      return [
        'com.example.game',
        'com.example.streaming',
        'io.github.vvb2060.keyattestation',
      ]
    }
    const result = await exec(`magisk --denylist ls 2>/dev/null | awk -F'|' '{print $1}' | grep -v "isolated"`)
    if (result.errno !== 0) return []
    return result.stdout.split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
  }

  async reboot(): Promise<void> {
    const result = await exec("svc power reboot || reboot")
    if (result.errno !== 0) throw new Error(`reboot failed (${result.errno})`)
  }

  async getXposedList(): Promise<string[]> {
    if (isDev()) {
      return [
        'org.lsposed.manager',
        'com.example.xposedmod1',
        'com.example.xposedmod2',
      ]
    }
    const basePath = await this.getBasePath()
    try {
      assertSpawnArgs([`${basePath}/common/get_extra.sh`])
    } catch {
      return []
    }
    return new Promise((resolve) => {
      let stdout = ''
      const proc = spawn('sh', [`${basePath}/common/get_extra.sh`, '--xposed'])
      proc.stdout.on('data', (chunk: string) => stdout += chunk + '\n')
      proc.on('exit', (code: number | null) => {
        if (code === 0) {
          resolve(stdout.split('\n')
            .map(line => line.trim())
            .filter(line => line.length > 0))
        } else {
          resolve([])
        }
      })
      proc.on('error', () => resolve([]))
    })
  }
}
