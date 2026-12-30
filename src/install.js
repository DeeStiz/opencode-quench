import {createHash, randomUUID} from 'node:crypto'
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const marker = '// Managed by opencode-quench\n'
const runtime = ['index.js', 'wait.js', 'context.js', 'guards.js']

async function existing(path) {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export async function settingsFor(dir) {
  const raw = await existing(join(dir, 'quench-plugin.json'))
  if (raw === undefined) return {}
  const settings = JSON.parse(raw)
  const flags = ['t3Wait', 'context', 'stableReads', 'loopProtection', 'reasoning', 'contextLabel']
  const record = v => v && typeof v === 'object' && !Array.isArray(v)
  const valid = (key, value) => {
    if (flags.includes(key)) return typeof value === 'boolean'
    if (key === 'contextModels') return Array.isArray(value) && value.every(v => typeof v === 'string' && v)
    if (key === 'previewChars') return Number.isInteger(value) && value >= 512 && value <= 135000
    if (key === 'efforts') return record(value) && Object.values(value).every(v => typeof v === 'string' && v)
    if (key === 'budgets') return record(value) && Object.values(value).every(row =>
      record(row) && Object.values(row).every(v => v === 'unlimited' ||
        (Number.isInteger(v) && v > 0 && v <= 1048576)))
    return false
  }
  if (!record(settings)) throw Error('Expected an object in quench-plugin.json')
  for (const [key, value] of Object.entries(settings))
    if (!valid(key, value)) throw Error('Unknown or invalid quench-plugin.json setting: ' + key)
  return settings
}

export async function checkLoader(dir) {
  const path = join(dir, 'plugins', 'opencode-quench.js')
  const previous = await existing(path)
  if (previous !== undefined && !previous.startsWith(marker)) throw Error('Unmanaged plugin at ' + path)
  return {path, previous}
}

export async function checkInstall(dir) {
  const loader = await checkLoader(dir)
  if (await existing(join(dir, 'plugins', 't3-wait.js')) !== undefined)
    throw Error('Move the old t3-wait.js outside plugins before installing')
  return loader
}

export async function installHooks(dir, settings = {}) {
  const {path, previous} = await checkInstall(dir)
  // Keep modules outside the auto-discovery directory. Switching the single
  // loader last prevents an update from mixing versions in a running session.
  const files = await Promise.all(runtime.map(f => readFile(new URL(f, import.meta.url))))
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update('\0')
  const version = 'quench-runtime/' + hash.digest('hex').slice(0, 20)
  const target = join(dir, version)
  await mkdir(target, {recursive: true, mode: 0o700})
  for (const [i, name] of runtime.entries()) {
    const dest = join(target, name)
    try { await writeFile(dest, files[i], {flag:'wx', mode:0o600}) }
    catch (error) {
      if (error.code !== 'EEXIST' || !(await readFile(dest)).equals(files[i])) throw error
    }
  }
  const loader = marker + "import {createPlugin} from '../" + version + "/index.js'\n" +
    'export default createPlugin(JSON.parse(' + JSON.stringify(JSON.stringify(settings)) + '))\n'
  if (loader === previous) return false
  await mkdir(join(dir, 'plugins'), {recursive:true, mode:0o700})
  const temp = path + '.' + randomUUID()
  await writeFile(temp, loader, {flag:'wx', mode:0o600})
  try { await rename(temp, path) }
  finally { await unlink(temp).catch(() => {}) }
  return true
}
