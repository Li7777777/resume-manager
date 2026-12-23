// 证书图片是私有仓附件。只接受当前奖项已登记的文件，不解析旧证据清单里的本机路径。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { inspectProfilePhoto, safeRepoFile as safeJoin } from './profile-photo.js'
import { readCategory, writeCategory } from './data-store.js'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const filename = /^[a-f0-9]{64}\.(jpg|png)$/
export const MAX_AWARD_PHOTO_BYTES = 12 * 1024 * 1024

function directory(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('奖项标识无效')
  return `assets/awards/${id}`
}

function findAward(repo, id) {
  directory(id)
  safeJoin(repo, 'data/awards.yml')
  const entries = readCategory(repo, 'awards')
  const matches = entries.filter(entry => entry.id === id)
  if (matches.length !== 1) throw new Error('无法唯一定位奖项，请刷新列表')
  const entry = matches[0]
  const photos = entry._awardPhotos ?? []
  if (!Array.isArray(photos)) throw new Error('证书图片记录格式错误')
  return { entries, entry, photos }
}

function lookup(photos, id, name) {
  if (typeof name !== 'string' || !filename.test(name)) return -1
  return photos.findIndex(photo => photo?.file === `${directory(id)}/${name}`)
}

export function readAwardPhoto(repo, id, name) {
  const { photos } = findAward(repo, id)
  const index = lookup(photos, id, name)
  if (index === -1) return null
  const file = safeJoin(repo, photos[index].file)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > MAX_AWARD_PHOTO_BYTES) return null
  const bytes = fs.readFileSync(file)
  if (digest(bytes) !== name.split('.')[0]) return null
  return { bytes, mime: name.endsWith('.jpg') ? 'image/jpeg' : 'image/png' }
}

// 批量整理和手动上传共用同一套校验及文件命名规则。
export function prepareAwardPhoto(id, bytes, label = '证书照片') {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('请选择 JPG 或 PNG 图片')
  if (bytes.length > MAX_AWARD_PHOTO_BYTES) throw new Error('图片不能超过 12 MB')
  if (typeof label !== 'string' || !label.trim() || label.length > 60) throw new Error('请填写 1 至 60 字的材料名称')
  const { extension } = inspectProfilePhoto(bytes)
  return { file: `${directory(id)}/${digest(bytes)}.${extension}`, label: label.trim() }
}

// 先以独占方式写入新副本，再原子更新 YAML。失败时仅回收本次生成的文件。
export function installAwardPhotos(repo, additions, save) {
  const created = []
  try {
    for (const { photo, bytes } of additions) {
      const target = safeJoin(repo, photo.file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (fs.existsSync(target) && fs.readFileSync(target).equals(bytes)) continue
      const fd = fs.openSync(target, 'wx')
      created.push(target)
      try { fs.writeFileSync(fd, bytes) } finally { fs.closeSync(fd) }
    }
    save()
  } catch (error) {
    for (const file of created) fs.rmSync(file, { force: true })
    throw error
  }
}

// 清理只针对本功能创建、且内容仍与文件名一致的仓内副本，绝不删除来源文件。
export function discardAwardCopies(repo, entry, photos = entry._awardPhotos) {
  if (!Array.isArray(photos)) return
  for (const photo of photos) {
    try {
      const name = path.posix.basename(photo.file)
      if (lookup([photo], entry.id, name) < 0) continue
      const file = safeJoin(repo, photo.file)
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && digest(fs.readFileSync(file)) === name.split('.')[0]) {
        fs.unlinkSync(file)
      }
    } catch { console.warn('[awards] 证书副本未能清理，原文件已保留') }
  }
}

export function updateAwardPhoto(repo, id, { bytes, label, replace, remove } = {}) {
  const { entries, entry, photos } = findAward(repo, id)
  const target = remove ?? replace
  const index = lookup(photos, id, target)
  if (target !== undefined && index < 0) throw new Error('这张图片已变更，请刷新后重试')
  const next = [...photos]
  const additions = []
  if (remove !== undefined) {
    next.splice(index, 1)
  } else {
    const photo = prepareAwardPhoto(id, bytes, label ?? photos[index]?.label)
    if (photos.some((p, i) => p.file === photo.file && i !== index)) throw new Error('该奖项已绑定这张图片')
    if (index >= 0) next[index] = photo
    else next.push(photo)
    additions.push({ photo, bytes })
  }
  if (next.length) entry._awardPhotos = next
  else delete entry._awardPhotos
  installAwardPhotos(repo, additions, () => writeCategory(repo, 'awards', entries))
  if (index >= 0 && !next.some(p => p.file === photos[index].file)) discardAwardCopies(repo, entry, [photos[index]])
  return entry
}
