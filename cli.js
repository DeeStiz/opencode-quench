#!/usr/bin/env node
import {setTimeout as delay} from 'node:timers/promises'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'
import {access, mkdir, unlink} from 'node:fs/promises'
import {syncCatalog} from './src/catalog.js'
import {checkInstall, checkLoader, installHooks, settingsFor} from './src/install.js'

const [action, directory, ...extra] = process.argv.slice(2)
const dir = directory ? resolve(directory) :
  join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode')
async function run() {
  if (extra.length || !['install','sync','watch','uninstall'].includes(action))
    throw Error('Usage: node cli.js install|sync|watch|uninstall [OpenCode config directory]')
  if (action === 'uninstall') {
    const {path, previous} = await checkLoader(dir)
    if (previous) await unlink(path)
    console.log('Hooks disabled. Provider configuration and runtime files retained.')
    return
  }
  const settings = await settingsFor(dir)
  for (const name of ['opencode.jsonc','opencode.toml']) {
    const found = await access(join(dir,name)).then(() => true, e => {
      if (e.code !== 'ENOENT') throw e
      return false
    })
    if (found) throw Error('Use an isolated JSON profile instead of writing alongside ' + name)
  }
  if (action === 'install') {
    await checkInstall(dir)
    await mkdir(dir, {recursive:true, mode:0o700})
  }
  const result = await syncCatalog(join(dir,'opencode.json'), {contextLabel:settings.contextLabel})
  console.log(result.count, 'Quench models, catalog', result.changed ? 'updated' : 'unchanged')
  if (action === 'install') console.log('Hooks', await installHooks(dir, settings) ? 'installed' : 'unchanged')
}
async function main() {
  if (action !== 'watch' || extra.length) return run()
  for (;;) {
    try { await run() }
    catch (error) { console.error('Catalog refresh failed:', error.message) }
    await delay(15 * 60 * 1000)
  }
}
main().catch(error => {
  console.error('opencode-quench:', error.message)
  process.exitCode = 1
})
