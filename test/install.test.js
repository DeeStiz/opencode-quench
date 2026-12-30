import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {installHooks, settingsFor} from '../src/install.js'

async function profile(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.run-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  return dir
}

test('isolated loader imports, repeat installation and independent hook switches', async t => {
  const dir = await profile(t)
  const settings = {t3Wait:false, context:false, reasoning:false, loopProtection:false}
  assert.deepEqual(await settingsFor(dir), {})
  await writeFile(join(dir, 'quench-plugin.json'), JSON.stringify(settings))
  assert.equal(await installHooks(dir, await settingsFor(dir)), true)
  assert.equal(await installHooks(dir, settings), false)
  const file = pathToFileURL(join(dir, 'plugins/opencode-quench.js'))
  const {default:plugin} = await import(file)
  await plugin.setup({})
  assert.equal(await installHooks(dir, {...settings, loopProtection:true}), true)
  const hooks = []
  const enabled = await import(file.href + '?update')
  await enabled.default.setup({session:{hook: name => hooks.push(name)}})
  assert.deepEqual(hooks, ['http.request'])
})

test('invalid settings, old wait or unmanaged loader are preserved', async t => {
  const dir = await profile(t)
  for (const bad of [{context:'false'}, {previewChars:10}, {badKey:true}, {budgets:{m:{low:-2}}}]) {
    await writeFile(join(dir,'quench-plugin.json'), JSON.stringify(bad))
    await assert.rejects(settingsFor(dir), /invalid/)
  }
  await mkdir(join(dir,'plugins'))
  await writeFile(join(dir,'plugins/t3-wait.js'), 'old')
  await assert.rejects(installHooks(dir), /old t3-wait/)
  const loader = join(dir,'plugins/opencode-quench.js')
  await writeFile(loader, 'handmade')
  await assert.rejects(installHooks(dir), /Unmanaged/)
  assert.equal(await readFile(loader,'utf8'), 'handmade')
})
