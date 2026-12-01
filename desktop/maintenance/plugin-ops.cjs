'use strict';
// R06/R07/U06：插件与 ComfyUI 的安装/更新/移除步骤（受限 Git 后端）。只提供 stage/apply/check 步骤，
// 必须由 MaintenanceTransaction 执行（备份 → staging → apply → check，失败自动恢复）。
// 规则：只接受 https Git 地址；版本固定到明确 revision；本地改动先保存为补丁，更新后重放，冲突进入“待处理”且保留补丁，不丢弃；
// Python 依赖用 Comfy 自己的 python -m pip 安装，并把 Python 环境目录纳入同一事务的备份范围。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {AppError, CODES} = require('../core/errors.cjs');
const {pluginPaths, installedPlugin} = require('../resources/plugin-inventory.cjs');
const {within} = require('./transaction.cjs');

function run(cmd, args, {cwd, timeoutMs = 600000, env, trimOutput = true} = {}) {
  return new Promise((resolve, reject) => execFile(cmd, args, {cwd, shell: false, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: {...process.env, GIT_TERMINAL_PROMPT: '0', ...env}}, (err, stdout, stderr) => err ? reject(Object.assign(new AppError(CODES.INTERNAL, `${path.basename(cmd)} ${args[0]} 失败：${(stderr || err.message).trim().slice(0, 2000)}`), {stdout, stderr})) : resolve({stdout: trimOutput ? stdout.trim() : stdout, stderr: stderr.trim()})));
}
const git = (cwd, args, o = {}) => run(o.gitPath ?? 'git', ['-C', cwd, ...args], o);
function assertGitUrl(url, {allowLocal = false} = {}) {
  if (allowLocal && path.isAbsolute(url)) return url;
  let u; try { u = new URL(url); } catch { throw new AppError(CODES.INVALID_ARGUMENT, '仓库地址无效。'); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new AppError(CODES.FORBIDDEN, '只接受不含账号信息的 https Git 地址。');
  return u.href.replace(/\/$/, '');
}
const pluginNameFromUrl = url => path.basename(String(url).replace(/\/$/, '').replace(/\.git$/, ''));
/** Python 环境目录（venv 或便携版 python_embeded），用于纳入备份范围。 */
function pythonEnvDir(python) {
  if (!python) return null;
  const dir = path.dirname(python);
  return /^(Scripts|bin)$/i.test(path.basename(dir)) ? path.dirname(dir) : dir;
}
async function pipInstall({python, requirements, cwd}) {
  if (!python || !fs.existsSync(python)) throw new AppError(CODES.NOT_FOUND, '未配置 ComfyUI 的 Python，无法安装依赖。');
  return run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', requirements], {cwd, timeoutMs: 1800000});
}

/** R07 安装：staging 克隆到固定 revision → apply 改名进入 custom_nodes → 可选安装依赖。 */
function installPlan({comfyRoot, url, revision = null, python = null, installDeps = false, allowLocal}) {
  const src = assertGitUrl(url, {allowLocal});
  const name = pluginNameFromUrl(src);
  if (!/^[\w.-]+$/.test(name)) throw new AppError(CODES.INVALID_ARGUMENT, `插件目录名无效：${name}`);
  const nodes = path.join(comfyRoot, 'custom_nodes'), target = path.join(nodes, name);
  const locations = pluginPaths(nodes, name);
  const ensureAbsent = () => { if (locations.some(file => fs.existsSync(file))) throw new AppError(CODES.CONFLICT, `已存在同名插件：${name}`); };
  ensureAbsent();
  // 同卷暂存才能直接改名发布；ComfyUI 不加载以 .disabled 结尾的目录。
  const staging = path.join(nodes, `.yz-install-${randomUUID()}.disabled`);
  let staged = false;
  const envDir = installDeps ? pythonEnvDir(python) : null;
  return {
    title: `安装插件 ${name}`, kind: 'plugin-install', target: name,
    roots: [nodes, ...(envDir ? [envDir] : [])], backupRoots: [...(envDir ? [envDir] : [])], requiredBytes: 512 * 1024 * 1024,
    async stage(ctx) {
      ensureAbsent();
      fs.mkdirSync(staging);
      staged = true;
      await run('git', ['clone', '--quiet', src, staging], {timeoutMs: 600000});
      if (revision) await git(staging, ['checkout', '--quiet', revision]);
      ctx.revision = (await git(staging, ['rev-parse', 'HEAD'])).stdout;
      ctx.log.push(`已克隆 ${src} @ ${ctx.revision}`);
    },
    async apply(ctx) {
      ensureAbsent();
      fs.renameSync(staging, target);
      staged = false;
      ctx.log.push(`已放入 ${target}`);
      const req = path.join(target, 'requirements.txt');
      if (installDeps && fs.existsSync(req)) { await pipInstall({python, requirements: req, cwd: target}); ctx.log.push('已安装 Python 依赖'); }
      else if (fs.existsSync(req)) ctx.log.push('插件有 requirements.txt，未安装依赖（未勾选）。');
    },
    async check() { return fs.existsSync(path.join(target, '__init__.py')) || fs.readdirSync(target).some(f => f.endsWith('.py')); },
    cleanup() { if (staged) fs.rmSync(staging, {recursive: true, force: true}); },
    result: () => ({name, path: target, needsRestart: true}),
  };
}
/** R07 移除：移到可恢复区（trash），不删除。 */
function removePlan({comfyRoot, name, trashDir, trash = null}) {
  const nodes = path.join(comfyRoot, 'custom_nodes');
  const from = installedPlugin(nodes, name);
  let to = path.join(trashDir, 'plugins', `${name}-${Date.now()}`);
  return {title: `移除插件 ${name}`, kind: 'plugin-remove', target: name, roots: [nodes], backupRoots: [], requiredBytes: 0,
    async apply(ctx) { if (trash) { to = trash.move(from, {kind: 'plugin', note: `插件 ${name}`}).stored; ctx.log.push(`已移到回收区 ${to}`); return; } fs.mkdirSync(path.dirname(to), {recursive: true}); try { fs.renameSync(from, to); } catch (e) { if (e.code !== 'EXDEV') throw e; fs.cpSync(from, to, {recursive: true}); fs.rmSync(from, {recursive: true}); } ctx.log.push(`已移到可恢复区 ${to}`); },
    async check() { return !fs.existsSync(from) && fs.existsSync(to); },
    result: () => ({name, trashPath: to, needsRestart: true})};
}
/** U06/R07 更新 Git 仓库（Comfy 本体或插件）到目标 revision；本地改动保存为补丁并重放。 */
function updatePlan({repoDir, revision, python = null, patchesDir, title, kind = 'update', updateDeps = true, fetch = true, platform = process.platform}) {
  if (!fs.existsSync(path.join(repoDir, '.git'))) throw new AppError(CODES.UNSUPPORTED, '不是 Git 仓库，无法按 revision 更新。');
  const envDir = updateDeps ? pythonEnvDir(python) : null;
  // 普通内置 venv 已随仓库目录备份。指向外部卷的 venv 仍需独立快照。
  const physicalRepo = fs.realpathSync.native(repoDir);
  const physicalEnv = envDir && fs.existsSync(envDir) ? fs.realpathSync.native(envDir) : null;
  const extraRoots = physicalEnv && !within(physicalRepo, physicalEnv) ? [physicalEnv] : [];
  const plan = {title: title ?? `更新 ${path.basename(repoDir)}`, kind, target: repoDir, roots: [repoDir, ...extraRoots], backupRoots: extraRoots, requiredBytes: 256 * 1024 * 1024, pending: null,
    async stage(ctx) {
      const metadata = await git(repoDir, ['rev-parse', '--path-format=relative', '--git-dir', '--git-common-dir']);
      const dirs = metadata.stdout.split(/\r?\n/);
      if (!dirs.every(dir => within(physicalRepo, fs.realpathSync.native(path.resolve(repoDir, dir))))) {
        throw new AppError(CODES.UNSUPPORTED, '此检出使用目录外的 Git 元数据，维护备份无法恢复其 HEAD 和索引。请在管理该工作树的 Git 仓库更新。');
      }
      if (fetch) await git(repoDir, ['fetch', '--quiet', '--tags', 'origin'], {timeoutMs: 300000});
      ctx.target = (await git(repoDir, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])).stdout;
      ctx.before = (await git(repoDir, ['rev-parse', 'HEAD'])).stdout;
      if ((await git(repoDir, ['ls-files', '--unmerged'])).stdout) throw new AppError(CODES.CONFLICT, '仓库有未解决的合并冲突，请解决后再更新。');
      ctx.patches = [];
      for (const part of ['index', 'worktree']) {
        const flags = part === 'index' ? ['--cached'] : [];
        fs.mkdirSync(patchesDir, {recursive: true});
        const file = path.join(patchesDir, `${path.basename(repoDir)}-${ctx.before.slice(0, 8)}-${randomUUID()}-${part}.patch`);
        // 让 Git 直接落盘，保留旧编码源文件的原始字节及补丁末尾空白。
        await git(repoDir, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--output=' + file, ...flags]);
        if (!fs.statSync(file).size) { fs.unlinkSync(file); continue; }
        ctx.patches.push({part, file});
        ctx.log.push(`本地改动已保存为补丁 ${file}`);
      }
      // R03/D07：切换前先验证补丁可在目标版本上重放（临时索引，不动工作区）；不能重放则阻止，环境不变
      if (ctx.patches.length) {
        const idx = path.join(os.tmpdir(), `yz-idx-${randomUUID()}`);
        const env = {GIT_INDEX_FILE: idx};
        try {
          await git(repoDir, ['read-tree', ctx.target], {env});
          for (const {file} of ctx.patches) await git(repoDir, ['apply', '--cached', '--whitespace=nowarn', file], {env});
        } catch (e) {
          const files = ctx.patches.map(p => p.file);
          plan.pending = {patchFile: files[0], patchFiles: files, reason: e.message.slice(0, 1000)};
          throw new AppError(CODES.CONFLICT, `本地改动无法在目标版本上重放，已取消更新。补丁保存在 ${files.join('、')}。`, {details: plan.pending});
        } finally { fs.rmSync(idx, {force: true}); }
      }
      // --force 会覆盖 ignored 文件及文件/目录祖先冲突，必须一并预检。
      // -z 保留中文、换行和前后空格的真实路径，不解析 Git 的引号转义输出。
      const untracked = (await git(repoDir, ['ls-files', '--others', '-z'], {trimOutput: false})).stdout.split('\0').filter(Boolean);
      if (untracked.length) {
        const key = name => { const value = name.replace(/\/$/, ''); return platform === 'win32' ? value.toLowerCase() : value; };
        const targetFiles = (await git(repoDir, ['ls-tree', '-r', '--name-only', '-z', ctx.target], {trimOutput: false})).stdout.split('\0').filter(Boolean).map(key);
        const inTarget = new Set(targetFiles), targetParents = new Set();
        const parents = name => { const parts = name.split('/'), out = []; for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/')); return out; };
        for (const file of targetFiles) for (const parent of parents(file)) targetParents.add(parent);
        const clash = untracked.filter(file => { const name = key(file); return inTarget.has(name) || targetParents.has(name) || parents(name).some(parent => inTarget.has(parent)); });
        if (clash.length) throw new AppError(CODES.CONFLICT, `未跟踪文件与目标版本冲突，已取消更新：${clash.slice(0, 5).join('、')}`, {details: {clash}});
      }
      ctx.reqBefore = await git(repoDir, ['show', `${ctx.before}:requirements.txt`]).then(r => r.stdout, () => null);
      ctx.reqAfter = await git(repoDir, ['show', `${ctx.target}:requirements.txt`]).then(r => r.stdout, () => null);
    },
    async apply(ctx) {
      // 本地改动已在补丁文件和事务备份中，强制切换（不依赖 git 用户身份，不用 stash）
      await git(repoDir, ['checkout', '--quiet', '--force', '--detach', ctx.target]);
      for (const {part, file} of ctx.patches) await git(repoDir, ['apply', '--whitespace=nowarn', ...(part === 'index' ? ['--index'] : []), file]);
      if (updateDeps && ctx.reqAfter !== null && ctx.reqAfter !== ctx.reqBefore) { await pipInstall({python, requirements: path.join(repoDir, 'requirements.txt'), cwd: repoDir}); ctx.log.push('requirements.txt 有变化，已安装依赖'); }
    },
    async check(ctx) {
      if ((await git(repoDir, ['rev-parse', 'HEAD'])).stdout !== ctx.target) return false;
      // 补丁效果仍在：反向应用可行即说明改动存在于工作区
      for (const {part, file} of ctx.patches) {
        try { await git(repoDir, ['apply', '--reverse', '--check', ...(part === 'index' ? ['--cached'] : []), file]); } catch { return false; }
      }
      if (updateDeps && python && plan.checkModules?.length) { try { await run(python, ['-c', plan.checkModules.map(m => `import ${m}`).join(';')], {timeoutMs: 120000}); } catch { return false; } }
      return true;
    },
    result: () => ({repo: repoDir, pending: plan.pending, needsRestart: true}),
  };
  return plan;
}
module.exports = {installPlan, removePlan, updatePlan, pythonEnvDir, assertGitUrl, pluginNameFromUrl, run, git};
