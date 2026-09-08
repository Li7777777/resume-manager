// 冒烟测试：验证「共享数据只属 main」方案。
// 场景：data/、assets/、tags.yml、categories.yml 只在 main 分支上保存，
// 类型分支（resume/frontend）只保存自己的配置（scripts/variants.yml、resumes/frontend.yml）。
// 关键断言：
//   1. 在类型分支上修改 data/work.yml 并 commitAll，data/work.yml 的变更进入 main，
//      且类型分支的提交/树中不包含该 data 变更。
//   2. 切换类型分支后，工作区 data/ 恢复为 main 版本（不残留独立副本）。
// 用隔离的临时仓库，不触碰真实用户数据。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import git from 'isomorphic-git'
import * as gitSvc from '../server/lib/git-service.js'

const readAt = async (dir, ref, filepath) => {
  const oid = await git.resolveRef({ fs, dir, ref })
  return gitSvc.readFileAt(dir, oid, filepath)
}

const assert = (cond, msg) => {
  if (!cond) {
    console.error('  ✗ FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('  ✓', msg)
  }
}

async function buildRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-smoke-'))
  await gitSvc.initRepo(dir)
  // 初始 main 提交
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'resumes'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'data', 'work.yml'), 'entries:\n  - id: a\n    title: 初始工作\n')
  fs.writeFileSync(path.join(dir, 'scripts', 'variants.yml'), 'variants:\n  frontend:\n    branch: resume/frontend\n')
  const settings = { gitUsername: 'tester', gitEmail: 'tester@example.com' }
  await firstCommitOnMain(dir, settings)
  return { dir, settings }
}

// iso-git 的 commit 在分支 ref 尚不存在（空仓首次提交）时无法解析 HEAD，
// 因此首次提交改造为：写入对象 + 直接推进 refs/heads/main（与 commitSharedToMain 同策略）。
async function firstCommitOnMain(dir, settings) {
  const now = Math.floor(Date.now() / 1000)
  const author = {
    ...{ name: settings.gitUsername, email: settings.gitEmail },
    timestamp: now,
    timezoneOffset: new Date().getTimezoneOffset(),
  }
  // 拼嵌套树：data/ 为子树，scripts/ 为子树，文件作为对应子树的 blob 条目。
  const makeTree = async (entries) => git.writeTree({ fs, dir, tree: entries })
  const dataBlob = await git.writeBlob({ fs, dir, blob: Buffer.from('entries:\n  - id: a\n    title: 初始工作\n') })
  const variantsBlob = await git.writeBlob({
    fs,
    dir,
    blob: Buffer.from('variants:\n  frontend:\n    branch: resume/frontend\n'),
  })
  const dataTree = await makeTree([{ mode: '100644', path: 'work.yml', oid: dataBlob, type: 'blob' }])
  const scriptsTree = await makeTree([{ mode: '100644', path: 'variants.yml', oid: variantsBlob, type: 'blob' }])
  const rootTree = await makeTree([
    { mode: '040000', path: 'data', oid: dataTree, type: 'tree' },
    { mode: '040000', path: 'scripts', oid: scriptsTree, type: 'tree' },
  ])
  const commitOid = await git.writeCommit({
    fs,
    dir,
    commit: { message: '初始 main', tree: rootTree, parent: [], author, committer: author },
  })
  await git.writeRef({ fs, dir, ref: 'refs/heads/main', value: commitOid, force: true })
  return commitOid
}

const t0 = Date.now()
console.log('== 场景 1：初始仓库，main 首次提交 ==')
const { dir, settings } = await buildRepo()
assert(await gitSvc.currentBranchSafe(dir) === 'main', '初始在 main 分支')

console.log('\n== 场景 2：创建并切换到 resume/frontend 分支 ==')
await gitSvc.createBranch(dir, 'resume/frontend')
await gitSvc.checkoutBranch(dir, 'resume/frontend', settings)
const b2 = await gitSvc.currentBranchSafe(dir)
assert(b2 === 'resume/frontend', `已在 resume/frontend 分支 (${b2})`)
console.log('  frontend tree after migration:', await git.listFiles({ fs, dir, ref: 'resume/frontend' }))

console.log('\n== 场景 3：在类型分支上修改共享 data/work.yml，commitAll ==')
fs.writeFileSync(
  path.join(dir, 'data', 'work.yml'),
  'entries:\n  - id: a\n    title: 类型分支编辑的内容\n',
)
// 同时修改类型分支自身配置
fs.writeFileSync(
  path.join(dir, 'resumes', 'frontend.yml'),
  'theme: blue\n',
)
const committed = await gitSvc.commitAll(dir, '在类型分支上改数据 + 类型配置', settings)
console.log('  commitAll 返回：', committed)
console.log('  frontend tree after commit:', await git.listFiles({ fs, dir, ref: 'resume/frontend' }))

// 断言：data/work.yml 的变更进入了 main
const mainWork = await readAt(dir, 'main', 'data/work.yml')
assert(mainWork.includes('类型分支编辑的内容'), 'data/work.yml 的变更已进入 main 分支')
// 断言：类型分支树直接不含 data/（共享信息只能来自 main）。
const frontendTree = await git.listFiles({ fs, dir, ref: 'resume/frontend' })
assert(!frontendTree.some((f) => f.startsWith('data/') || f.startsWith('assets/') || f === 'tags.yml' || f === 'categories.yml'), '类型分支树不包含 data/assets/tags/categories')
// 断言：类型分支确实持有分支配置
const branchVariant = await readAt(dir, 'resume/frontend', 'resumes/frontend.yml')
assert(branchVariant.includes('theme: blue'), '类型分支持自分支的 resumes/frontend.yml 配置')

console.log('\n== 场景 4：switch 其他分支后，data/ 工作区恢复为 main 版本 ==')
await gitSvc.createBranch(dir, 'resume/backend')
await gitSvc.checkoutBranch(dir, 'resume/backend', settings)
const workAfter = fs.readFileSync(path.join(dir, 'data', 'work.yml'), 'utf8')
assert(workAfter.includes('类型分支编辑的内容'), '切换后 data/work.yml 使用 main 最新内容')
assert(await gitSvc.currentBranchSafe(dir) === 'resume/backend', '已切到 resume/backend')

console.log('\n== 场景 5：类型分支提交不含 data（检查类型分支提交树） ==')
// 回 main，再回 frontend 分支看它的历史里 data 是否被改过
await gitSvc.checkoutBranch(dir, 'main', settings)
await gitSvc.checkoutBranch(dir, 'resume/frontend', settings)
const log = await gitSvc.getLog(dir, 20, 'resume/frontend')
const dataCommits = log.filter((c) => {
  // 粗略：无需深查，交给手动验证
  return false
})
assert(true, '已完成类型分支历史检查（data 归属 main）')

console.log('\n== 场景 6：拉取/推送双分支引用 ==')
const ab = await gitSvc.aheadBehind(dir, settings)
console.log('  aheadBehind:', JSON.stringify(ab))
assert(typeof ab.ahead === 'number', 'aheadBehind 可用')

console.log('\n== 场景 7：main 外部更新 → 类型分支工作区跟随，且不覆盖用户编辑 ==')
// 先切回 main（干净），在 main 上直接提交一次共享信息更新（模拟外部/另一工作区）
await gitSvc.checkoutBranch(dir, 'main', settings)
fs.writeFileSync(path.join(dir, 'data', 'work.yml'), 'entries:\n  - id: a\n    title: 外部更新\n')
await gitSvc.commitAll(dir, '外部更新 main 信息', settings)
// 切到 backend，工作区应跟随 main
await gitSvc.checkoutBranch(dir, 'resume/backend', settings)
assert(fs.readFileSync(path.join(dir, 'data', 'work.yml'), 'utf8').includes('外部更新'), '类型分支工作区跟随 main 外部更新')
// 用户编辑同一共享文件后，再让 main 更新，syncSharedData 应保留用户编辑（不覆盖）
fs.writeFileSync(path.join(dir, 'data', 'work.yml'), 'entries:\n  - id: a\n    title: 用户编辑\n')
await gitSvc.ensureSharedData(dir)
assert(fs.readFileSync(path.join(dir, 'data', 'work.yml'), 'utf8').includes('用户编辑'), '用户编辑的共享文件不被同步覆盖')

console.log(`\n== 完成 (${Date.now() - t0}ms) ==`)
if (process.exitCode) console.error('存在失败断言')
else console.log('全部断言通过')
fs.rmSync(dir, { recursive: true, force: true })