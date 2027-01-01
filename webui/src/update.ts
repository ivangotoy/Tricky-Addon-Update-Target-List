import { exec } from 'kernelsu-alt'
import { Cli } from './cli'
import { file } from './file'
import type { Config } from './conifg/config'
import { GITHUB_REPO } from './constant'

const RAW_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}`
const UPDATE_JSON_URL = `${RAW_URL}/main/update.json`
const NIGHTLY_LINK = `https://nightly.link/${GITHUB_REPO}/workflows/build/main?preview`
const MIRROR_BASE = 'https://gh.sevencdn.com/'
const UPDATE_PROP = `/common/update/module.prop`

// the downloaded zip does not match update.json (or update.json names no hash): retrying cannot help
export class UpdateIntegrityError extends Error {}

export interface UpdateInfo {
  available: boolean
  version: string | null
  versionCode: number | null
}

export class UpdateManager {
  #cli: Cli
  #config: Config
  // bumped by cancelChecks() (updates turned off): a stable check started before it leaves module.prop alone
  // when update.json arrives (what it reports is left to the caller, which knows the channel now)
  #checkSeq = 0

  constructor(cli: Cli, config: Config) {
    this.#cli = cli
    this.#config = config
  }

  async #getLocalVersionCode(): Promise<number> {
    try {
      const basePath = await this.#cli.getBasePath()
      const value = await this.#cli.grepProp('versionCode', basePath + UPDATE_PROP)
      return value ? parseInt(value, 10) : 0
    } catch {
      return 0
    }
  }

  // version= of the installed module (common/update/module.prop keeps it while module.prop is hidden)
  async #getLocalVersion(): Promise<string> {
    try {
      const basePath = await this.#cli.getBasePath()
      return (await this.#cli.grepProp('version', basePath + UPDATE_PROP)) ?? ''
    } catch {
      return ''
    }
  }

  async showModule(show: boolean): Promise<void> {
    if (await this.#config.isModuleVisible) return
    try {
      const basePath = await this.#cli.getBasePath()
      if (show) {
        await file.copy(basePath + UPDATE_PROP, `${basePath}/module.prop`)
      } else {
        await file.delete(`${basePath}/module.prop`)
      }
    } catch {}
  }

  cancelChecks(): void {
    this.#checkSeq++
  }

  async checkUpdate(channel: 'stable' | 'canary'): Promise<UpdateInfo> {
    if (channel === 'stable') return this.#checkStableUpdate()
    return this.#checkCanaryUpdate()
  }

  async update(channel: 'stable' | 'canary'): Promise<boolean> {
    if (channel === 'stable') return this.#performStableUpdate()
    return this.#performCanaryUpdate()
  }

  async getChangelog(channel: 'stable' | 'canary', versionCode?: number | null): Promise<string> {
    if (channel === 'canary') return `A new version is available: ${versionCode ?? 'unknown'}`
    return this.#getStableChangelog()
  }

  async #checkStableUpdate(): Promise<UpdateInfo> {
    const seq = this.#checkSeq
    try {
      const response = await fetch(UPDATE_JSON_URL, { signal: AbortSignal.timeout(30000) })
      if (!response.ok) return { available: false, version: null, versionCode: null }

      const data = (await response.json()) as { versionCode: number; version: string }
      const localVersionCode = await this.#getLocalVersionCode()

      if (seq === this.#checkSeq) this.showModule(data.versionCode > localVersionCode)

      return {
        available: data.versionCode > localVersionCode,
        version: data.version,
        versionCode: data.versionCode,
      }
    } catch {
      return { available: false, version: null, versionCode: null }
    }
  }

  async #performStableUpdate(): Promise<boolean> {
    const response = await fetch(UPDATE_JSON_URL, { signal: AbortSignal.timeout(30000) })
    if (!response.ok) throw new Error('Failed to fetch stable update info')
    const data = (await response.json()) as { zipUrl: string; zipSha256?: unknown }
    return this.#downloadAndInstall(data.zipUrl, data.zipSha256)
  }

  async #getStableChangelog(): Promise<string> {
    try {
      const response = await fetch(UPDATE_JSON_URL, { signal: AbortSignal.timeout(30000) })
      if (!response.ok) return 'Failed to fetch changelog'
      const data = (await response.json()) as { version?: string; changelog?: string }
      if (!data.changelog || !data.version) return 'No changelog available'

      const changelogResp = await fetch(data.changelog, { signal: AbortSignal.timeout(30000) })
      if (!changelogResp.ok) return 'Failed to fetch changelog'
      const fullChangelog = await changelogResp.text()

      const lines = fullChangelog.split('\n')
      const start = lines.indexOf(`### ${data.version}`)
      if (start === -1) return fullChangelog

      // every section from the remote version down to the installed version's own (not shown); when the installed
      // version has no section (an older or upstream build), only the remote version's section
      const installed = await this.#getLocalVersion()
      let end = installed ? lines.indexOf(`### ${installed}`, start + 1) : -1
      if (end === -1) {
        end = lines.findIndex((line, i) => i > start && line.startsWith('### '))
        if (end === -1) end = lines.length
      }
      return lines.slice(start, end).join('\n').trim()
    } catch {
      return 'Failed to fetch changelog'
    }
  }

  async #getCanaryZipUrl(): Promise<string | null> {
    try {
      const basePath = await this.#cli.getBasePath()
      const tmpDir = `${basePath}/common/tmp`
      const nightlyPage = `${tmpDir}/nightly.html`

      await file.createDirectory(tmpDir)
      await this.#cli.downloadFile(NIGHTLY_LINK, nightlyPage)
      const html = await file.read(nightlyPage)
      await file.delete(nightlyPage)

      const match = html.match(/href="([^"]+\.zip)"/)
      if (!match) return null

      const href = match[1]
      return href.startsWith('http') ? href : `https://nightly.link${href}`
    } catch {
      return null
    }
  }

  async #checkCanaryUpdate(): Promise<UpdateInfo> {
    try {
      const localVersionCode = await this.#getLocalVersionCode()
      const zipUrl = await this.#getCanaryZipUrl()
      if (!zipUrl) return { available: false, version: null, versionCode: null }

      const parts = zipUrl.split('-')
      const remoteVersionCode = parts.length >= 2 ? parseInt(parts[parts.length - 2], 10) : NaN
      if (isNaN(remoteVersionCode)) return { available: false, version: null, versionCode: null }

      return {
        available: remoteVersionCode > localVersionCode,
        version: String(remoteVersionCode),
        versionCode: remoteVersionCode,
      }
    } catch {
      return { available: false, version: null, versionCode: null }
    }
  }

  async #performCanaryUpdate(): Promise<boolean> {
    const zipUrl = await this.#getCanaryZipUrl()
    if (!zipUrl) throw new Error('Failed to fetch nightly link')

    return this.#downloadAndInstall(zipUrl, undefined)
  }

  async #downloadFile(url: string, destPath: string): Promise<void> {
    try {
      await this.#cli.downloadFile(url, destPath)
    } catch {
      await this.#cli.downloadFile(`${MIRROR_BASE}${url}`, destPath)
    }
  }

  // zipSha256: sha256 of the zip from update.json (written by release_files() in .forgejo/module-ci.conf)
  async #downloadAndInstall(url: string, zipSha256: unknown): Promise<boolean> {
    const expected = typeof zipSha256 === 'string' ? zipSha256.toLowerCase() : ''
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new UpdateIntegrityError('update.json has no valid zipSha256')
    const basePath = await this.#cli.getBasePath()
    const tmpDir = `${basePath}/common/tmp`
    const download = `${tmpDir}/module.zip`
    const zip = `${tmpDir}/module-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`

    await file.createDirectory(tmpDir)
    await this.#downloadFile(url, download).catch(async (error) => {
      await file.delete(download).catch(() => {})
      throw error
    })
    // another download (Install tapped again, a page closed before) may still write to module.zip: what is checked and
    // installed is a copy no other process knows (a rename would keep the file the other one has open)
    // a page closed during the install leaves its copy: old ones go first, a recent one may still be read by an install
    const hash = await exec(`find '${tmpDir}' -name 'module-*.zip' -mmin +60 -delete; cp '${download}' '${zip}' && sha256sum '${zip}'`)
    const actual = hash.errno === 0 ? hash.stdout.toLowerCase().match(/[0-9a-f]{64}/)?.[0] : undefined
    if (actual !== expected) {
      await file.delete(zip).catch(() => {})
      await file.delete(download).catch(() => {})
      if (!actual) throw new Error('module.zip sha256 could not be computed')
      throw new UpdateIntegrityError('module.zip sha256 mismatch')
    }
    try {
      await this.#cli.installModule(zip)
    } catch {
      return false
    }
    return true
  }
}
