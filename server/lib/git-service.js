// Git 同步服务：基于 isomorphic-git 的纯 JS 实现，无需本机 git CLI
import fs from 'node:fs'
import path from 'node:path'
import git from 'isomorphic-git'
import http from 'isomorphic-git/http/node'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { diffLines } from 'diff'
import { getSharedDataState, setSharedDataMainOid } from './manager-state.js'

// 代理支持：Node 的 https.request 不读 HTTP(S)_PROXY 环境变量，
// 而 curl / git CLI 会读。当环境存在代理时（如 Clash），必须显式隧道，
// 否则直连可能被重置（ECONNRESET / Request timed out）。
const PROXY_URL =
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy ||
  null
const AGENT = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined

// isomorphic-git 的 push/fetch 不透传 agent（v1.41 签名无该参数），
// 因此这里包装 http 客户端，把代理 agent 注入每一次请求。
function httpClient() {
  if (!AGENT) return http
  return {
    request: (req) => http.request({ ...req, agent: AGENT }),
  }
}

// 状态码含义：0=不存在 1=一致 2=已修改 3=?
const STATUS_NAME = {
  '0': 'deleted',
  '1': 'unmodified',
  '2': 'added',
  '3': 'modified',
  '5': 'untracked',
}

export function isRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'))
}

export async function initRepo(dir) {
  if (isRepo(dir)) return false
  await git.init({ fs, dir, defaultBranch: 'main' })
  return true
}

export async function getRemoteUrl(dir, remote = 'origin') {
  const remotes = await git.listRemotes({ fs, dir }).catch(() => [])
  return remotes.find((r) => r.remote === remote)?.url || remotes[0]?.url || null
}

export async function currentBranchSafe(dir) {
  return git.currentBranch({ fs, dir }).catch(() => null)
}

export async function listBranches(dir) {
  const [local, remote, current] = await Promise.all([
    git.listBranches({ fs, dir }).catch(() => []),
    git.listBranches({ fs, dir, remote: 'origin' }).catch(() => []),
    currentBranchSafe(dir),
  ])
  return { local, remote, current }
}

export async function createBranch(dir, branch) {
  const local = await git.listBranches({ fs, dir })
  if (local.includes(branch)) return { created: false, branch }
  await git.branch({ fs, dir, ref: branch, checkout: false })
  return { created: true, branch }
}

const SHARED_ROOTS = new Set(['data', 'assets', 'tags.yml', 'categories.yml'])

function sharedRoot(filepath) {
  const normalized = String(filepath || '').replace(/\\/g, '/')
  const root = normalized.split('/')[0]
  return SHARED_ROOTS.has(root) ? root : null
}

export function isSharedPath(filepath) {
  return !!sharedRoot(filepath)
}

function dirtyMatrix(matrix) {
  return matrix.filter(([, head, workdir, stage]) => !(head === 1 && workdir === 1 && stage === 1))
}

function mapKeys(map) {
  return map ? [...map.keys()] : []
}

function sameSnapshotEntry(a, b) {
  if (!a && !b) return true
  if (!a || !b) return false
  return Buffer.from(a.content).equals(Buffer.from(b.content))
}

function worktreeFileSnapshot(dir) {
  const files = new Map()
  const addFile = (absolute, relative) => {
    try {
      const stat = fs.lstatSync(absolute)
      if (!stat.isFile()) return
      files.set(relative.replace(/\\/g, '/'), {
        content: fs.readFileSync(absolute),
        mode: stat.mode & 0o111 ? '100755' : '100644',
      })
    } catch {
      /* 文件可能在扫描期间被删除 */
    }
  }
  const walk = (absolute, relative) => {
    let names = []
    try {
      names = fs.readdirSync(absolute)
    } catch {
      return
    }
    for (const name of names) {
      // 仅过滤证件照替换事务文件；共享目录中其他隐藏文件仍属于 Git 数据。
      if (/^\.profile-photo-.*\.(tmp|bak)$/.test(name)) continue
      const child = path.join(absolute, name)
      const childRelative = `${relative}/${name}`
      try {
        const stat = fs.lstatSync(child)
        if (stat.isDirectory()) walk(child, childRelative)
        else if (stat.isFile()) addFile(child, childRelative)
      } catch {
        /* 跳过无法读取的条目 */
      }
    }
  }
  for (const root of ['data', 'assets']) {
    const absolute = path.join(dir, root)
    try {
      if (fs.lstatSync(absolute).isDirectory()) walk(absolute, root)
      else addFile(absolute, root)
    } catch {
      /* 目录或文件不存在 */
    }
  }
  for (const root of ['tags.yml', 'categories.yml']) {
    addFile(path.join(dir, root), root)
  }
  return files
}

async function sharedTreeSnapshot(dir, rootTree) {
  const files = new Map()
  const walk = async (entries, prefix) => {
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.path}` : entry.path
      if (entry.type === 'tree') {
        const { tree } = await git.readTree({ fs, dir, oid: entry.oid })
        await walk(tree, relative)
      } else if (entry.type === 'blob') {
        const { blob } = await git.readBlob({ fs, dir, oid: entry.oid })
        files.set(relative, { content: Buffer.from(blob), oid: entry.oid, mode: entry.mode })
      }
    }
  }
  for (const entry of rootTree.filter((item) => SHARED_ROOTS.has(item.path))) {
    if (entry.type === 'tree') {
      const { tree } = await git.readTree({ fs, dir, oid: entry.oid })
      await walk(tree, entry.path)
    } else if (entry.type === 'blob') {
      const { blob } = await git.readBlob({ fs, dir, oid: entry.oid })
      files.set(entry.path, { content: Buffer.from(blob), oid: entry.oid, mode: entry.mode })
    }
  }
  return files
}

async function snapshotFromOid(dir, oid) {
  const { commit } = await git.readCommit({ fs, dir, oid })
  const { tree } = await git.readTree({ fs, dir, oid: commit.tree })
  return { oid, commit, tree, files: await sharedTreeSnapshot(dir, tree) }
}

async function refSnapshot(dir, ref) {
  const oid = await git.resolveRef({ fs, dir, ref })
  return snapshotFromOid(dir, oid)
}

async function trySnapshotFromOid(dir, oid) {
  if (!oid) return null
  try {
    return await snapshotFromOid(dir, oid)
  } catch {
    return null
  }
}

async function tryRefSnapshot(dir, ref) {
  try {
    return await refSnapshot(dir, ref)
  } catch {
    return null
  }
}

function sharedFilesEqual(left, right) {
  const paths = new Set([...mapKeys(left), ...mapKeys(right)])
  for (const relative of paths) {
    if (!sameSnapshotEntry(left?.get(relative), right?.get(relative))) return false
  }
  return true
}

// 把 main 的共享信息文件同步到当前工作区。只有当工作区仍是当前类型分支
// 或 main 的旧快照时才覆盖，用户正在编辑的内容会保留下来等待提交。
async function syncSharedData(dir, { force = false } = {}) {
  const branch = await currentBranchSafe(dir)
  if (!branch) return { changed: false, branch }
  const main = await tryRefSnapshot(dir, 'main')
  if (!main) return { changed: false, branch }
  if (branch === 'main') {
    setSharedDataMainOid(dir, main.oid, branch)
    return { changed: false, branch, mainOid: main.oid }
  }

  const current = await tryRefSnapshot(dir, branch)
  const sharedState = getSharedDataState(dir)
  const branchChanged = !!sharedState.branch && sharedState.branch !== branch
  const baseline = (await trySnapshotFromOid(dir, sharedState.mainOid)) || current
  const work = worktreeFileSnapshot(dir)
  const paths = new Set([...mapKeys(baseline?.files), ...mapKeys(main.files), ...mapKeys(work)])
  let changed = false
  let hasUserEdit = false
  for (const relative of paths) {
    const baselineEntry = baseline?.files.get(relative)
    const mainEntry = main.files.get(relative)
    const workEntry = work.get(relative)
    const isUserEdit = !force && !branchChanged && !sameSnapshotEntry(workEntry, baselineEntry) && !sameSnapshotEntry(workEntry, mainEntry)
    if (isUserEdit) {
      hasUserEdit = true
      continue
    }

    const target = path.join(dir, relative)
    if (mainEntry) {
      if (!sameSnapshotEntry(workEntry, mainEntry)) {
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, mainEntry.content)
        changed = true
      }
    } else if (workEntry) {
      fs.rmSync(target, { force: true })
      changed = true
    }
  }
  if (!hasUserEdit) setSharedDataMainOid(dir, main.oid, branch)
  return { changed, branch, mainOid: main.oid, hasUserEdit }
}

export async function ensureSharedData(dir) {
  return syncSharedData(dir)
}

function statusForSharedFile(workEntry, mainEntry) {
  if (!workEntry && mainEntry) return 'deleted'
  if (workEntry && !mainEntry) return 'added'
  return 'modified'
}

async function workingTreeChanges(dir) {
  const branch = (await currentBranchSafe(dir)) || 'main'
  const matrix = await git.statusMatrix({ fs, dir })
  const branchPaths = dirtyMatrix(matrix)
    .map(([filepath]) => filepath)
    .filter((filepath) => !isSharedPath(filepath))
  let sharedPaths = dirtyMatrix(matrix)
    .map(([filepath]) => filepath)
    .filter((filepath) => isSharedPath(filepath))

  if (branch !== 'main') {
    const [main, work] = await Promise.all([
      tryRefSnapshot(dir, 'main'),
      Promise.resolve(worktreeFileSnapshot(dir)),
    ])
    const paths = new Set([...mapKeys(main?.files), ...mapKeys(work)])
    sharedPaths = [...paths].filter((relative) => !sameSnapshotEntry(work.get(relative), main?.files.get(relative)))
  }
  return {
    branch,
    sharedPaths: [...new Set(sharedPaths)].sort(),
    branchPaths: [...new Set(branchPaths)].sort(),
  }
}

async function resetSharedIndex(dir, ref = 'main') {
  const [current, main] = await Promise.all([
    tryRefSnapshot(dir, ref),
    tryRefSnapshot(dir, 'main'),
  ])
  const work = worktreeFileSnapshot(dir)
  const paths = new Set([...mapKeys(current?.files), ...mapKeys(main?.files), ...mapKeys(work)])
  for (const filepath of paths) {
    if (!isSharedPath(filepath)) continue
    await git.remove({ fs, dir, filepath }).catch(() => {})
  }
}

async function writeTreeFromFiles(dir, files, prefix = '') {
  const children = new Map()
  for (const [relative, snapshot] of files) {
    const marker = prefix ? `${prefix}/` : ''
    if (prefix && !relative.startsWith(marker)) continue
    const rest = prefix ? relative.slice(marker.length) : relative
    if (!rest) {
      children.set('', { file: snapshot })
      continue
    }
    const parts = rest.split('/')
    const name = parts[0]
    const childPath = prefix ? `${prefix}/${name}` : name
    const child = children.get(name) || { files: new Map() }
    if (parts.length === 1) child.file = snapshot
    else child.files.set(relative, snapshot)
    child.path = childPath
    children.set(name, child)
  }

  const tree = []
  for (const [name, child] of [...children.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!name) continue
    if (child.file) {
      const oid = await git.writeBlob({ fs, dir, blob: child.file.content })
      tree.push({ mode: child.file.mode || '100644', path: name, oid, type: 'blob' })
    } else {
      const oid = await writeTreeFromFiles(dir, child.files, child.path)
      tree.push({ mode: '040000', path: name, oid, type: 'tree' })
    }
  }
  return git.writeTree({ fs, dir, tree })
}

async function mainTreeWithSharedFiles(dir, mainTree, files) {
  const tree = mainTree.filter((entry) => !SHARED_ROOTS.has(entry.path))
  const byRoot = new Map()
  for (const [relative, snapshot] of files) {
    const root = sharedRoot(relative)
    if (!root) continue
    if (!byRoot.has(root)) byRoot.set(root, new Map())
    byRoot.get(root).set(relative, snapshot)
  }

  for (const root of SHARED_ROOTS) {
    const rootFiles = byRoot.get(root)
    if (!rootFiles || rootFiles.size === 0) continue
    if (root === 'data' || root === 'assets') {
      const oid = await writeTreeFromFiles(dir, rootFiles, root)
      tree.push({ mode: '040000', path: root, oid, type: 'tree' })
    } else {
      const snapshot = rootFiles.get(root)
      if (!snapshot) continue
      const oid = await git.writeBlob({ fs, dir, blob: snapshot.content })
      tree.push({ mode: snapshot.mode || '100644', path: root, oid, type: 'blob' })
    }
  }
  return tree.sort((a, b) => a.path.localeCompare(b.path))
}

async function commitSharedToMain(dir, message, settings, branch) {
  const main = await refSnapshot(dir, 'main')
  const baseline = (await trySnapshotFromOid(dir, getSharedDataState(dir).mainOid))
    || await tryRefSnapshot(dir, branch)
  const work = worktreeFileSnapshot(dir)
  const conflicts = []
  if (baseline) {
    const paths = new Set([...mapKeys(baseline.files), ...mapKeys(main.files), ...mapKeys(work)])
    for (const relative of paths) {
      const before = baseline.files.get(relative)
      const current = main.files.get(relative)
      const edited = work.get(relative)
      if (!sameSnapshotEntry(before, current) && !sameSnapshotEntry(edited, before) && !sameSnapshotEntry(edited, current)) {
        conflicts.push(relative)
      }
    }
  }
  if (conflicts.length > 0) {
    throw new Error(`共享信息与 main 分支发生冲突：${conflicts.slice(0, 8).join('、')}${conflicts.length > 8 ? ' 等' : ''}；请先拉取并处理后再提交`)
  }
  if (sharedFilesEqual(work, main.files)) return null
  const tree = await mainTreeWithSharedFiles(dir, main.tree, work)
  const now = Math.floor(Date.now() / 1000)
  const author = {
    name: settings.gitUsername || 'resume-manager',
    email: settings.gitEmail || 'resume-manager@localhost',
    timestamp: now,
    timezoneOffset: new Date().getTimezoneOffset(),
  }
  const oid = await git.writeCommit({
    fs,
    dir,
    commit: { message, tree: await git.writeTree({ fs, dir, tree }), parent: [main.oid], author, committer: author },
  })
  await git.writeRef({ fs, dir, ref: 'refs/heads/main', value: oid, force: true })
  return oid
}

async function branchContainsSharedData(dir, branch) {
  if (!branch || branch === 'main') return false
  const snapshot = await tryRefSnapshot(dir, branch)
  return (snapshot?.files.size || 0) > 0
}

export async function checkoutBranch(dir, branch, settings) {
  const current = await currentBranchSafe(dir)
  if (current === branch) {
    await ensureSharedData(dir)
    if (settings && await branchContainsSharedData(dir, branch)) {
      await commitAll(dir, '自动迁移：共享信息改由 main 管理', settings)
    }
    return branch
  }

  await ensureSharedData(dir)
  let changes = await workingTreeChanges(dir)
  if (changes.sharedPaths.length > 0 || changes.branchPaths.length > 0) {
    if (!settings) {
      throw new Error(`工作区有未提交改动，请先在「Git 同步看板」提交；信息管理改动会保存到 main 分支`)
    }
    await commitAll(dir, '自动保存：切换类型前保存修改', settings)
    changes = await workingTreeChanges(dir)
    if (changes.sharedPaths.length > 0 || changes.branchPaths.length > 0) {
      throw new Error('自动保存后仍有未提交改动，请手动处理后再切换类型')
    }
  }

  await git.checkout({ fs, dir, ref: branch, force: true })
  await syncSharedData(dir, { force: true })
  if (settings && await branchContainsSharedData(dir, branch)) {
    await commitAll(dir, '自动迁移：共享信息改由 main 管理', settings)
  }
  const after = await workingTreeChanges(dir)
  if (after.sharedPaths.length > 0 || after.branchPaths.length > 0) {
    throw new Error(`切换到 ${branch} 后仍有未提交改动，请手动处理`)
  }
  return branch
}

export async function deleteBranch(dir, branch) {
  const current = await currentBranchSafe(dir)
  if (current === branch) throw new Error('不能删除当前正在使用的类型分支，请先切换到其他类型')
  const local = await git.listBranches({ fs, dir })
  if (!local.includes(branch)) return { deleted: false, branch }
  await git.deleteBranch({ fs, dir, ref: branch })
  return { deleted: true, branch }
}

// 读取指定提交（sha）下某文件的文本内容（用于历史版本 YAML 快照）；支持短 sha。
// data/ 属于 main 的共享信息，历史页查看这类文件时始终读取当前 main 快照，
// 避免把类型分支继承的旧 data/ 树误认为独立数据版本。
export async function readFileAt(dir, sha, filepath) {
  const relative = repoRelativePath(dir, filepath)
  if (!relative) throw new Error('非法路径')
  const oid = isSharedPath(relative)
    ? await git.resolveRef({ fs, dir, ref: 'main' })
    : await git.expandOid({ fs, dir, oid: sha }).catch(() => sha)
  const { blob } = await git.readBlob({ fs, dir, oid, filepath: relative })
  return Buffer.from(blob).toString('utf8')
}

export async function expandOid(dir, sha) {
  return git.expandOid({ fs, dir, oid: sha }).catch(() => sha)
}

function statusBadge(head, workdir, stage) {
  // 未跟踪：head=0, workdir=2, stage=0
  if (head === 0 && workdir === 2 && stage === 0) return 'untracked'
  if (stage === 0 && workdir === 2) return 'deleted' // 暂存区删除
  if (stage === 2) return 'added'
  if (stage === 3) return 'modified'
  if (stage === 0 && head !== 0 && workdir === 0) return 'deleted'
  if (workdir === 2 && stage === 1) return 'modified'
  return 'unmodified'
}

export async function getStatus(dir, settings) {
  if (!isRepo(dir)) return { ok: false, error: '目录不是 git 仓库' }
  await ensureSharedData(dir)
  const branch = await git.currentBranch({ fs, dir }).catch(() => null)
  const remotes = await git.listRemotes({ fs, dir }).catch(() => [])
  const remoteUrl = remotes[0]?.url || null
  const head = await git.resolveRef({ fs, dir, ref: branch || 'HEAD' }).catch(() => null)
  const matrix = await git.statusMatrix({ fs, dir })
  const files = []
  for (const [filepath, headS, workS, stageS] of matrix) {
    if (isSharedPath(filepath) && branch !== 'main') continue
    const badge = statusBadge(headS, workS, stageS)
    if (badge !== 'unmodified') files.push({ path: filepath, badge })
  }

  if (branch !== 'main') {
    const [main, work] = await Promise.all([
      tryRefSnapshot(dir, 'main'),
      Promise.resolve(worktreeFileSnapshot(dir)),
    ])
    const paths = new Set([...mapKeys(main?.files), ...mapKeys(work)])
    for (const filepath of [...paths].sort()) {
      const workEntry = work.get(filepath)
      const mainEntry = main?.files.get(filepath)
      if (!sameSnapshotEntry(workEntry, mainEntry)) {
        files.push({ path: filepath, badge: statusForSharedFile(workEntry, mainEntry), shared: true })
      }
    }
  }
  return { ok: true, branch, remoteUrl, head, files, remotes: remotes.map((r) => r.url) }
}

export async function getLog(dir, depth = 20, ref = 'HEAD') {
  const commits = await git.log({ fs, dir, depth, ref })
  return commits.map((c) => ({
    oid: c.oid,
    short: c.oid.slice(0, 7),
    message: c.commit.message.trim().split('\n')[0],
    author: c.commit.author.name,
    email: c.commit.author.email,
    timestamp: c.commit.author.timestamp,
  }))
}

// 非 main 分支的 Git 看板同时展示类型配置提交和 main 的信息提交。
// 共同祖先只保留 main 来源，避免同一提交在时间轴上重复出现。
export async function getActivityLog(dir, depth = 20, ref = null) {
  const branch = ref || (await currentBranchSafe(dir)) || 'main'
  if (branch === 'main') return (await getLog(dir, depth, 'main')).map((commit) => ({ ...commit, source: 'main' }))
  const [mainCommits, branchCommits] = await Promise.all([
    getLog(dir, depth, 'main').catch(() => []),
    getLog(dir, depth, branch).catch(() => []),
  ])
  const byOid = new Map(mainCommits.map((commit) => [commit.oid, { ...commit, source: 'main' }]))
  for (const commit of branchCommits) {
    if (!byOid.has(commit.oid)) byOid.set(commit.oid, { ...commit, source: 'branch' })
  }
  return [...byOid.values()]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, depth)
}

function authCallback(settings) {
  return () => ({
    username: settings.gitUsername || 'x-access-token',
    password: settings.token || '',
  })
}

export async function commitAll(dir, message, settings) {
  const author = {
    name: settings.gitUsername || 'resume-manager',
    email: settings.gitEmail || 'resume-manager@localhost',
  }
  await ensureSharedData(dir)
  const branch = (await currentBranchSafe(dir)) || 'main'

  // 第一次连接模板仓库时可能还没有 refs/heads/main；指定 ref/空 parent
  // 让 isomorphic-git 正确生成首个提交，而不是尝试读取不存在的 HEAD。
  const currentOid = await git.resolveRef({ fs, dir, ref: branch }).catch(() => null)
  if (!currentOid) {
    await git.add({ fs, dir, filepath: '.' })
    const firstOid = await git.commit({
      fs,
      dir,
      ref: branch,
      parent: [],
      message,
      author,
      committer: author,
    })
    setSharedDataMainOid(dir, branch === 'main' ? firstOid : null, branch)
    return { oid: firstOid, branchOid: firstOid, mainOid: branch === 'main' ? firstOid : null, branch }
  }

  const mainBefore = branch === 'main' ? null : await git.resolveRef({ fs, dir, ref: 'main' })
  let sharedOid = null
  try {
    // data/、assets/、tags.yml 和 categories.yml 属于 main。当前在类型分支时，
    // 先用工作区内容创建一个只更新 main 共享路径的提交，再提交当前分支的类型配置。
    sharedOid = branch === 'main' ? null : await commitSharedToMain(dir, message, settings, branch)

    await git.add({ fs, dir, filepath: '.' })
    let branchNeedsMigration = false
    if (branch !== 'main') {
      // shared 路径在工作区中是 main 的内容；从类型分支索引彻底移除，
      // 使该分支树只保存类型配置，不再保留 data/ 等独立副本。
      await resetSharedIndex(dir, branch)
      branchNeedsMigration = await branchContainsSharedData(dir, branch)
    }

    const changes = branch === 'main' ? null : await workingTreeChanges(dir)
    if (branch !== 'main' && !changes.branchPaths.length && !branchNeedsMigration) {
      if (sharedOid) setSharedDataMainOid(dir, sharedOid, branch)
      return { oid: sharedOid || null, branchOid: null, mainOid: sharedOid || null, branch }
    }

    const branchOid = await git.commit({ fs, dir, message, author, committer: author })
    setSharedDataMainOid(dir, sharedOid || (branch === 'main' ? branchOid : mainBefore), branch)
    return {
      oid: branchOid || sharedOid || null,
      branchOid: branchOid || null,
      mainOid: sharedOid || null,
      branch,
    }
  } catch (error) {
    // 第二个提交失败时撤回 main 引用，避免出现只提交了共享信息的半完成操作。
    if (sharedOid && mainBefore) {
      await git.writeRef({ fs, dir, ref: 'refs/heads/main', value: mainBefore, force: true }).catch(() => {})
      setSharedDataMainOid(dir, mainBefore, branch)
    }
    throw error
  }
}

export async function fetchRemote(dir, settings, remote = 'origin') {
  await git.fetch({
    fs,
    http: httpClient(),
    dir,
    remote,
    ref: 'HEAD',
    singleBranch: false,
    prune: true, // 远程已删除的分支同步清理本地远程跟踪引用，避免类型列表残留
    onAuth: authCallback(settings),
    onAuthFailure: () => ({ cancel: true }),
  })
  return true
}

async function fastForwardRef(dir, branch, remote) {
  const remoteRef = `${remote}/${branch}`
  const remoteOid = await git.resolveRef({ fs, dir, ref: remoteRef }).catch(() => null)
  if (!remoteOid) return { branch, updated: false }
  const localOid = await git.resolveRef({ fs, dir, ref: branch }).catch(() => null)
  if (localOid === remoteOid) return { branch, updated: false, oid: remoteOid }
  if (localOid && !(await git.isDescendent({ fs, dir, oid: remoteOid, ancestor: localOid, depth: -1 }))) {
    throw new Error(`远程 ${branch} 不是本地分支的快进更新，请先处理分叉历史`)
  }
  await git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: remoteOid, force: true })
  return { branch, updated: true, oid: remoteOid }
}

export async function pullRemote(dir, settings, remote = 'origin') {
  await ensureSharedData(dir)
  const branch = (await git.currentBranch({ fs, dir })) || 'main'
  const changes = await workingTreeChanges(dir)
  if (changes.sharedPaths.length || changes.branchPaths.length) {
    throw new Error('工作区有未提交改动，请先提交后再拉取远程更新')
  }

  // 先抓取所有分支，再只移动引用；非 main 分支不会因为拉取 main 数据而改写当前工作树。
  await fetchRemote(dir, settings, remote)
  const refs = branch === 'main' ? ['main'] : [branch, 'main']
  const ff = []
  for (const ref of refs) ff.push(await fastForwardRef(dir, ref, remote))
  await git.checkout({ fs, dir, ref: branch, force: true })
  await syncSharedData(dir, { force: true })
  return { ff, branch, sharedBranch: branch === 'main' ? null : 'main' }
}

async function pushBranch(dir, settings, branch, remote) {
  return git.push({
    fs,
    http: httpClient(),
    dir,
    remote,
    ref: branch,
    onAuth: authCallback(settings),
    onAuthFailure: () => ({ cancel: true }),
  })
}

export async function pushRemote(dir, settings, remote = 'origin') {
  const branch = (await git.currentBranch({ fs, dir })) || 'main'
  // 先推 main 再推类型分支：类型分支 CI 会从 origin/main 取共享信息，
  // 避免 CI 在 main 未推送时读到旧数据。
  const refs = branch === 'main' ? ['main'] : ['main', branch]
  const results = []
  for (const ref of refs) results.push(await pushBranch(dir, settings, ref, remote))
  return {
    branch,
    results,
    pushed: results.flatMap((result) => result?.pushed || []),
  }
}

export async function aheadBehind(dir, settings, remote = 'origin') {
  const branch = (await git.currentBranch({ fs, dir })) || 'main'
  const count = async (ref, remoteRef) => {
    const local = await git.log({ fs, dir, ref }).catch(() => [])
    const remoteLog = await git.log({ fs, dir, ref: remoteRef }).catch(() => [])
    const localOids = new Set(local.map((c) => c.oid))
    const remoteOids = new Set(remoteLog.map((c) => c.oid))
    let ahead = 0
    for (const c of local) if (!remoteOids.has(c.oid)) ahead++
    let behind = 0
    for (const c of remoteLog) if (!localOids.has(c.oid)) behind++
    return { ahead, behind, localCount: local.length, remoteCount: remoteLog.length }
  }

  const current = await count(branch, `${remote}/${branch}`)
  if (branch === 'main') return current
  const main = await count('main', `${remote}/main`)
  return {
    ...current,
    mainAhead: main.ahead,
    mainBehind: main.behind,
    ahead: current.ahead + main.ahead,
    behind: current.behind + main.behind,
  }
}

function repoRelativePath(dir, filepath) {
  const base = path.resolve(dir)
  const absolute = path.resolve(base, String(filepath || ''))
  const relative = path.relative(base, absolute)
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null
  return relative.replace(/\\/g, '/')
}

export async function getDiff(dir, filepath) {
  const relative = repoRelativePath(dir, filepath)
  if (!relative) return null
  const abs = path.join(dir, relative)
  if (!fs.existsSync(abs)) return null
  let headText = ''
  try {
    const branch = await currentBranchSafe(dir)
    const ref = branch !== 'main' && isSharedPath(relative) ? 'main' : 'HEAD'
    const headOid = await git.resolveRef({ fs, dir, ref })
    const { blob } = await git.readBlob({ fs, dir, oid: headOid, filepath: relative })
    headText = Buffer.from(blob).toString('utf8')
  } catch {
    headText = ''
  }
  const workText = fs.readFileSync(abs, 'utf8')
  const hunks = diffLines(headText, workText)
  return hunks
    .map((h) => ({
      value: h.value,
      added: h.added || false,
      removed: h.removed || false,
    }))
    .slice(0, 400)
}

export async function projectOverview(dir, settings) {
  if (!dir || !fs.existsSync(dir)) {
    return { configured: false, error: '未配置数据仓路径或目录不存在' }
  }
  if (!isRepo(dir)) {
    return { configured: true, isRepo: false, error: '目录不是 git 仓库（请先 git init）' }
  }
  const status = await getStatus(dir, settings)
  const ab = await aheadBehind(dir, settings).catch(() => ({ ahead: 0, behind: 0 }))
  const log = await getActivityLog(dir, 8).catch(() => [])
  return {
    configured: true,
    isRepo: true,
    branch: status.branch,
    remoteUrl: status.remoteUrl,
    head: status.head,
    dirty: status.files.length,
    ahead: ab.ahead,
    behind: ab.behind,
    recentCommits: log,
  }
}
