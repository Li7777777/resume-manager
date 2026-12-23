import React, { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, ImageOff, ImagePlus, Maximize2, RefreshCw, Trash2 } from 'lucide-react'
import { api } from '../api'
import type { Entry } from '../types'
import { Button, Modal } from './ui'

interface AwardPhoto {
  file: string
  label: string
}

function photosOf(entry: Entry): AwardPhoto[] {
  if (!Array.isArray(entry._awardPhotos)) return []
  return entry._awardPhotos.filter(photo => typeof photo?.file === 'string' && typeof photo.label === 'string')
}

const baseUrl = (entry: Entry) => `/api/entries/awards/${encodeURIComponent(entry.id!)}/photos`
const filename = (photo: AwardPhoto) => photo.file.split('/').pop()!
const photoUrl = (entry: Entry, photo: AwardPhoto) => `${baseUrl(entry)}/${encodeURIComponent(filename(photo))}`

function Photo({ src, alt, small = false }: { src: string; alt: string; small?: boolean }) {
  const [failed, setFailed] = useState(false)
  if (failed) return (
    <span className="flex items-center gap-2 text-xs text-amber-300" role="status">
      <ImageOff size={16} />{small ? '失效' : '图片无法加载，请重新绑定。'}
    </span>
  )
  return <img src={src} alt={alt} draggable={false} loading={small ? 'lazy' : 'eager'} decoding="async"
    className={small ? 'h-full w-full object-contain' : 'max-h-[52vh] max-w-full object-contain'}
    onError={() => setFailed(true)} />
}

export function AwardPhotoRow({ entry, onOpen }: { entry: Entry; onOpen: () => void }) {
  const photos = photosOf(entry)
  const first = photos[0]
  return (
    <button type="button" onClick={onOpen} aria-label={`${first ? '查看' : '绑定'}证书图片，${entry.name}`}
      className="mt-3 flex w-full items-center gap-3 border-t border-zinc-800 pt-3 text-left text-xs text-indigo-300 hover:text-indigo-200 focus-visible:outline-indigo-400">
      {first ? <>
        <span className="flex h-14 w-20 shrink-0 items-center justify-center overflow-hidden rounded bg-zinc-950">
          <Photo key={first.file} src={photoUrl(entry, first)} alt={first.label} small />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-zinc-200" title={first.label}>{first.label}</span>
          <span className="mt-1 block text-zinc-400">共 {photos.length} 张</span>
        </span>
        <Maximize2 size={14} /><span className="shrink-0">查看图片</span>
      </> : <><ImagePlus size={16} />绑定证书图片</>}
    </button>
  )
}

export function AwardPhotoDialog({ entry, onClose, onChange }: {
  entry: Entry
  onClose: () => void
  onChange: (updated: Entry) => void
}) {
  const photos = photosOf(entry)
  const [index, setIndex] = useState(0)
  const position = Math.min(index, Math.max(0, photos.length - 1))
  const current = photos[position]
  const [pending, setPending] = useState<{ file: File; url: string; replace?: string } | null>(null)
  const [label, setLabel] = useState('证书照片')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const replace = useRef<AwardPhoto | undefined>(undefined)
  const src = pending?.url || (current && photoUrl(entry, current))

  useEffect(() => () => { if (pending) URL.revokeObjectURL(pending.url) }, [pending])

  function choose(photo?: AwardPhoto) {
    replace.current = photo
    input.current?.click()
  }

  function selectFile(file?: File) {
    if (!file) return
    if (!['image/jpeg', 'image/png'].includes(file.type)) return setError('请选择 JPG 或 PNG 图片。')
    if (file.size > 12 * 1024 * 1024) return setError('图片超过 12 MB，请压缩后重新选择。')
    setError('')
    setLabel(replace.current?.label ?? '证书照片')
    setPending({ file, url: URL.createObjectURL(file), replace: replace.current && filename(replace.current) })
  }

  async function submit() {
    if (busy) return
    if (!pending && !confirm(`确定移除「${current.label}」吗？将删除私有仓中的图片副本，原始文件不受影响。`)) return
    setBusy(true)
    setError('')
    try {
      const params = new URLSearchParams({ label: label.trim() })
      if (pending?.replace) params.set('replace', pending.replace)
      const { entry: updated } = pending
        ? await api.upload<{ entry: Entry }>(`${baseUrl(entry)}?${params}`, pending.file)
        : await api.del<{ entry: Entry }>(photoUrl(entry, current))
      onChange(updated)
      setIndex(pending && !pending.replace ? photosOf(updated).length - 1 : position)
      setPending(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open wide title="证书与获奖证明" onClose={() => { if (!busy) onClose() }}>
      <h4 className="mb-3 break-words text-sm font-medium text-zinc-100">{String(entry.name || '未命名')}</h4>
      <input ref={input} type="file" accept="image/jpeg,image/png" className="hidden" aria-label="选择证明图片"
        onChange={e => { selectFile(e.target.files?.[0]); e.target.value = '' }} />
      {src ? (
        <div className="flex min-h-40 items-center justify-center overflow-hidden rounded-lg bg-zinc-950 p-2">
          <Photo key={src} src={src} alt={pending ? '待绑定图片' : current.label} />
        </div>
      ) : (
        <button type="button" onClick={() => choose()} className="flex min-h-44 w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-600 text-sm text-indigo-300 hover:border-indigo-400">
          <ImagePlus size={24} />选择证书照片或获奖证明
        </button>
      )}
      {pending ? (
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-auto text-xs text-zinc-300">材料名称
            <input className="mt-1.5 block w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100" value={label} maxLength={60} disabled={busy} onChange={e => setLabel(e.target.value)} />
          </label>
          <Button disabled={busy} onClick={() => { setPending(null); setError('') }}>取消</Button>
          <Button variant="primary" loading={busy} disabled={busy || !label.trim()} onClick={submit}>{pending.replace ? '确认更换' : '确认绑定'}</Button>
        </div>
      ) : current && <>
        <div className="mt-3 flex items-center gap-3">
          <span className="min-w-0 flex-1 break-words text-sm text-zinc-200" aria-live="polite">{current.label}</span>
          {photos.length > 1 && <>
            <Button size="sm" aria-label="上一张" disabled={busy || position === 0} onClick={() => { setIndex(position - 1); setError('') }}><ChevronLeft size={16} /></Button>
            <span className="text-xs tabular-nums text-zinc-300">{position + 1} / {photos.length}</span>
            <Button size="sm" aria-label="下一张" disabled={busy || position === photos.length - 1} onClick={() => { setIndex(position + 1); setError('') }}><ChevronRight size={16} /></Button>
          </>}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-4">
          <a className="mr-auto inline-flex items-center gap-1.5 py-2 text-xs text-indigo-300 hover:underline" href={src} target="_blank" rel="noreferrer"><Maximize2 size={14} />放大查看</a>
          <a className="inline-flex items-center gap-1.5 px-2 py-2 text-xs text-zinc-300 hover:text-white" href={src} download={`${String(entry.name)}-${current.label}.${filename(current).split('.').pop()}`}><Download size={14} />下载</a>
          <Button size="sm" variant="danger" loading={busy} disabled={busy} onClick={submit}><Trash2 size={14} />移除</Button>
          <Button size="sm" disabled={busy} onClick={() => choose(current)}><RefreshCw size={14} />更换</Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => choose()}><ImagePlus size={14} />添加图片</Button>
        </div>
      </>}
      {error && <p className="mt-3 text-sm text-red-300" role="alert">{error}</p>}
      <p className="mt-3 text-xs leading-5 text-zinc-400">支持 JPG、PNG，每张不超过 12 MB。图片随私有仓同步，不会出现在简历中。</p>
    </Modal>
  )
}
