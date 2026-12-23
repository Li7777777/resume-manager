import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import express from 'express'
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
// Isolate both settings and per-repo state before importing the application modules.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-award-test-home-'))
process.env.HOME = process.env.USERPROFILE = home
const config = path.join(home, '.resume-manager')
process.env.RM_CONFIG_DIR = config
fs.mkdirSync(config)
test.after(() => fs.rmSync(home, { recursive: true, force: true }))
const { getEntry, writeCategory, stripMeta } = await import('../server/lib/data-store.js')
const { installAwardPhotos, prepareAwardPhoto, readAwardPhoto, updateAwardPhoto } = await import('../server/lib/award-photos.js')

const fixture = () => [
  { id: 'first', name: '示例竞赛一等奖', tags: [], _data: { evidence: ['历史文件.jpg'] } },
  { id: 'second', name: '示例竞赛二等奖', tags: [] },
]
const image = { width: 2, height: 2, data: Buffer.alloc(16, 255) }
const jpg = jpeg.encode(image).data
const png = PNG.sync.write(image)

function setup(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-award-test-'))
  t.after(() => fs.rmSync(repo, { force: true, recursive: true }))
  writeCategory(repo, 'awards', fixture())
  return repo
}

test('award photo API isolates awards, preserves ordinary edits, and cleans only managed copies', async t => {
  const repo = setup(t)
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ repoPath: repo }))
  const { getRepoPath } = await import('../server/config.js')
  assert.equal(getRepoPath(), repo)
  const { default: api } = await import('../server/routes/api.js')
  const app = express()
  app.use(express.json())
  app.use('/api', api)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const root = `http://127.0.0.1:${server.address().port}/api/entries/awards`
  const url = `${root}/first/photos`
  const upload = (bytes, suffix = '') => fetch(url + suffix, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: bytes })
  const result = await (await upload(jpg, '?label=' + encodeURIComponent('一等证明'))).json()
  const photo = result.entry._awardPhotos[0]
  assert.equal(photo.label, '一等证明')
  const name = path.basename(photo.file)
  const response = await fetch(`${url}/${name}`)
  assert.equal(response.headers.get('content-type'), 'image/jpeg')
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpg)
  assert.equal((await fetch(`${root}/second/photos/${name}`)).status, 404)
  assert.equal((await upload(jpg)).status, 400)
  assert.equal((await upload(Buffer.from('not an image'))).status, 400)
  const edit = await fetch(`${root}/first`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...fixture()[0], name: '示例奖项（更新）', _awardPhotos: [{ file: '../outside' }] }) })
  assert.equal(edit.status, 200)
  assert.deepEqual(getEntry(repo, 'awards', 'first')._awardPhotos, [photo])
  const added = await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png })).json()
  assert.equal(added.entry._awardPhotos.length, 2)
  assert.deepEqual(stripMeta(added.entry), { name: '示例奖项（更新）' })
  const remove = await fetch(`${url}/${path.basename(added.entry._awardPhotos[1].file)}`, { method: 'DELETE' })
  assert.equal(remove.status, 200)
  assert.deepEqual((await remove.json()).entry._awardPhotos, [photo])
  const replaced = await (await fetch(`${url}?replace=${name}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png })).json()
  assert.equal(replaced.entry._awardPhotos[0].label, photo.label)
  assert.equal(fs.existsSync(path.join(repo, photo.file)), false)
  assert.equal((await upload(jpg, `?replace=${name}`)).status, 400)
  const otherFile = path.join(repo, 'assets/awards/first/other.png')
  fs.writeFileSync(otherFile, png)
  assert.equal((await fetch(`${root}/first`, { method: 'DELETE' })).status, 200)
  assert.equal(fs.existsSync(path.join(repo, replaced.entry._awardPhotos[0].file)), false)
  assert.ok(fs.existsSync(otherFile))
})

test('failed binding rolls back new files; no external paths, links, or invalid files', t => {
  const repo = setup(t)
  assert.throws(() => updateAwardPhoto(repo, 'missing', { bytes: jpg }))
  assert.throws(() => updateAwardPhoto(repo, '../first', { bytes: jpg }))
  assert.throws(() => prepareAwardPhoto('first', Buffer.alloc(12 * 1024 * 1024 + 1)), /12 MB/)
  assert.throws(() => prepareAwardPhoto('first', jpg.subarray(0, 20)))
  const photo = prepareAwardPhoto('first', jpg)
  const file = path.join(repo, photo.file)
  assert.throws(() => installAwardPhotos(repo, [{ photo, bytes: jpg }], () => { throw new Error('write failed') }), /write failed/)
  assert.equal(fs.existsSync(file), false)
  assert.equal(getEntry(repo, 'awards', 'first')._awardPhotos, undefined)
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-award-external-'))
  t.after(() => fs.rmSync(external, { recursive: true, force: true }))
  fs.rmdirSync(path.dirname(file))
  fs.symlinkSync(external, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => updateAwardPhoto(repo, 'first', { bytes: jpg }), /符号链接/)
  assert.deepEqual(fs.readdirSync(external), [])
  fs.unlinkSync(path.dirname(file))
  updateAwardPhoto(repo, 'first', { bytes: jpg })
  fs.writeFileSync(file, png)
  assert.equal(readAwardPhoto(repo, 'first', path.basename(photo.file)), null)
  assert.equal(readAwardPhoto(repo, 'first', '../other'), null)
  assert.throws(() => updateAwardPhoto(repo, 'first', { remove: '../other' }))
  const entry = updateAwardPhoto(repo, 'first', { remove: path.basename(photo.file) })
  assert.deepEqual(entry._data, fixture()[0]._data)
  assert.ok(fs.existsSync(file))
})
