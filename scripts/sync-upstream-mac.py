#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""上游一键同步工具：把 TianLin0509/ai-hub 的最新（或指定）版本快照合入 macOS 移植分支。

用法（在仓库根目录运行）：
    python3 scripts/sync-upstream-mac.py --check          # 只读：对比上游最新 tag 与本机 main 最新 tag
    python3 scripts/sync-upstream-mac.py --tag v1.0.3     # 同步到指定 tag（默认取最新 release）
    python3 scripts/sync-upstream-mac.py --dry-run --tag v1.0.3   # 只演练，不写任何 git 历史

它做的事：
    1. 通过 GitHub API 查 TianLin0509/ai-hub 最新 release tag（先探测 gh auth token，无 token 走匿名；
       请求带 macOS 系统代理/环境变量代理/直连三重兜底），对比本机 main 分支最新 tag。
    2. 拉取目标 tag 的源码树：先从本机 .git 及可选额外本地仓库（环境变量 HUB_REUSE_REPOS，冒号分隔）
       复用相同 SHA 的 blob（git cat-file）；只对缺失的 blob 用 16 并发下载——
       无 token 时走 raw.githubusercontent.com（按 tag + URL 编码路径，彻底绕开 60 次/小时匿名 API 限流），
       有 token 时仍走 GitHub API 的 /git/blobs（base64），避免直连克隆慢/断流。
    3. 用 git 底层命令（hash-object / mktree / commit-tree / update-ref）在 main 上提交新版快照并打 tag，
       不搅动当前工作树。
    4. 在 feat/macos-port 上先建备份分支 backup/mac-before-<tag>，再 git merge main --no-edit。
    5. 无论是否冲突，都生成 .mac-port/sync-report.md：冲突文件、上游新增含 Windows 专属关键词的文件，
       以及（无冲突时）自动跑 node --check + npm test + node scripts/audit-public.js 的结果，并打印一行摘要。

红线：本脚本会写 .git（提交/tag/merge）。--check 与 --dry-run 不写任何 git 历史。
"""
import argparse
import base64
import concurrent.futures
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timezone

REPO_OWNER = 'TianLin0509'
REPO_NAME = 'ai-hub'
API_BASE = 'https://api.github.com/repos/{}/{}'.format(REPO_OWNER, REPO_NAME)
CONCURRENCY = 16
MAIN_BRANCH = 'main'
PORT_BRANCH = 'feat/macos-port'
REPORT_PATH = '.mac-port/sync-report.md'
RAW_BASE = 'https://raw.githubusercontent.com/{}/{}'.format(REPO_OWNER, REPO_NAME)

# 拉取缺失 blob 时额外复用的本地仓库（git 对象按内容寻址，同名内容 SHA 一致，可直接搬）。
# 通过环境变量 HUB_REUSE_REPOS 指定（冒号分隔多个目录），默认为空以避免写死本机路径。
EXTRA_REUSE_REPOS_DEFAULT = []

WINDOWS_KEYWORDS = [
    r'.ps1', r'.bat', r'.cmd', r'powershell', r'WindowsPowerShell', r'cmd.exe', r'cmd /c',
    r'%LOCALAPPDATA%', r'%APPDATA%', r'%USERPROFILE%', r'%TEMP%', r'C:\\', r'D:\\',
    r'electron.exe', r'reg add', r'reg.exe', r'Start-Process', r'Get-Process', r'junction',
    r'windows-shell', r'win-unpacked', r'AppData', r'SystemRoot', r'comspec', r'\.lnk',
]


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def run(cmd, cwd=None, check=True, input_bytes=None, timeout=None):
    proc = subprocess.run(cmd, cwd=cwd, input=input_bytes, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout)
    if check and proc.returncode != 0:
        detail = (proc.stderr or b'').decode('utf-8', 'replace').strip()
        raise RuntimeError('命令失败: {} -> {} {}'.format(' '.join(cmd), proc.returncode, detail[:400]))
    return proc


def git(args, cwd=None, check=True, input_bytes=None):
    return run(['git'] + args, cwd=cwd, check=check, input_bytes=input_bytes)


def git_stdout(args, cwd=None, check=True):
    return git(args, cwd=cwd, check=check).stdout.decode('utf-8', 'replace').strip()


def detect_token():
    """探测 GitHub token：环境变量优先，其次 gh auth token；都没有则匿名（公共仓库可用，限流更低）。"""
    for key in ('GITHUB_TOKEN', 'GH_TOKEN'):
        value = os.environ.get(key)
        if value:
            return value
    try:
        proc = subprocess.run(['gh', 'auth', 'token'], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=10)
        value = proc.stdout.decode('utf-8', 'replace').strip()
        if proc.returncode == 0 and value:
            return value
    except Exception:
        pass
    return None


def macos_proxy_url():
    """macOS：用 scutil --proxy 动态读当前系统 HTTP 代理（HTTPProxy/HTTPPort），返回 'host:port' 或 None。

    系统设置里开的代理不会进环境变量，urllib 默认也读不到；这里显式读取，避免写死旧端口。
    """
    if sys.platform != 'darwin':
        return None
    try:
        proc = subprocess.run(['scutil', '--proxy'], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=10)
        if proc.returncode != 0:
            return None
        text = proc.stdout.decode('utf-8', 'replace')
    except Exception:
        return None
    if re.search(r'\bHTTPEnable\s*:\s*1\b', text) is None:
        return None
    host = re.search(r'\bHTTPProxy\s*:\s*(\S+)', text)
    port = re.search(r'\bHTTPPort\s*:\s*(\d+)', text)
    if not host or not port:
        return None
    return '{}:{}'.format(host.group(1), port.group(1))


def http_get(url, token, timeout=30):
    """GET 原始字节；按 macos 系统代理 → 环境变量代理 → 直连 三重兜底。"""
    headers = {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'ai-hub-mac-sync',
    }
    if token:
        headers['Authorization'] = 'Bearer ' + token
    mac_proxy = macos_proxy_url()
    attempts = []
    if mac_proxy:
        attempts.append(('macos-system-proxy', urllib.request.ProxyHandler({'http': 'http://' + mac_proxy, 'https': 'http://' + mac_proxy})))
    attempts.append(('env-proxy', None))
    attempts.append(('direct', urllib.request.ProxyHandler({})))
    last_error = None
    for label, handler in attempts:
        try:
            opener = urllib.request.build_opener() if handler is None else urllib.request.build_opener(handler)
            req = urllib.request.Request(url, headers=headers)
            with opener.open(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:  # noqa: BLE001 - 多重兜底，记录后换下一方式
            last_error = exc
    raise RuntimeError('GitHub 请求失败 {}：{}'.format(url, last_error))


def api_json(path, token):
    raw = http_get(API_BASE + path, token)
    data = json.loads(raw.decode('utf-8', 'replace'))
    if isinstance(data, dict) and 'documentation_url' in data and 'message' in data:
        raise RuntimeError('GitHub API 错误（{}）：{}'.format(path, data.get('message')))
    return data


def latest_release_tag(token):
    data = api_json('/releases/latest', token)
    tag = data.get('tag_name')
    if not tag:
        raise RuntimeError('没取到最新 release tag：' + json.dumps(data, ensure_ascii=False)[:200])
    return tag


def resolve_tag_commit(token, tag):
    """把 tag 名解析成 commit sha（带注释的 tag 需要多解一层）。"""
    data = api_json('/git/ref/tags/{}'.format(tag), token)
    obj = data.get('object', {})
    if obj.get('type') == 'commit':
        return obj['sha']
    if obj.get('type') == 'tag':
        inner = api_json('/git/tags/{}'.format(obj['sha']), token)
        return inner['object']['sha']
    raise RuntimeError('无法解析 tag {} 的 commit：{}'.format(tag, json.dumps(obj, ensure_ascii=False)[:200]))


def _collect_blobs(tree):
    return [(e['path'], e['sha'], e.get('mode', '100644')) for e in tree if e.get('type') == 'blob']


def _walk_subtrees(token, items, prefix):
    """recursive=1 被截断时的退化路径：逐子树请求。"""
    entries = []
    for item in items:
        path = prefix + item.get('path', '')
        if item.get('type') == 'tree':
            sub = api_json('/git/trees/{}'.format(item['sha']), token)
            entries.extend(_walk_subtrees(token, sub.get('tree', []), path + '/'))
        elif item.get('type') == 'blob':
            entries.append((path, item['sha'], item.get('mode', '100644')))
        # type == 'commit' 是 gitlink（子模块），跳过
    return entries


def fetch_tree_recursive(token, tree_sha):
    """拉取整棵树，返回 [(相对路径, blob sha, mode), ...]。优先 recursive=1 一次拿全，截断时退化逐子树。"""
    data = api_json('/git/trees/{}?recursive=1'.format(tree_sha), token)
    entries = _collect_blobs(data.get('tree', []))
    if not data.get('truncated'):
        return entries
    log('源码树过大被 GitHub 截断，退化为逐子树拉取…')
    root = api_json('/git/trees/{}'.format(tree_sha), token)
    return _walk_subtrees(token, root.get('tree', []), '')


def git_object_exists(sha):
    return git(['cat-file', '-e', sha], check=False).returncode == 0


def git_objects_exist(shas, cwd=None):
    """批量判断 blob 是否已在某仓库的 .git（一次 cat-file --batch-check 调用，避免逐个子进程）。"""
    if not shas:
        return set()
    payload = ''.join(sha + '\n' for sha in shas)
    proc = git(['cat-file', '--batch-check'], cwd=cwd, input_bytes=payload.encode('utf-8'))
    present = set()
    for line in proc.stdout.decode('utf-8', 'replace').splitlines():
        fields = line.split()
        if fields and fields[-1] != 'missing':
            present.add(fields[0])
    return present


def git_cat_blob(sha, cwd=None):
    return git(['cat-file', 'blob', sha], cwd=cwd).stdout


def git_hash_object(content, cwd=None, write=True):
    args = ['hash-object'] + (['-w'] if write else []) + ['--stdin']
    return git(args, cwd=cwd, input_bytes=content).stdout.decode('ascii').strip()


def git_blob_sha(content):
    """纯 Python 算 git blob SHA（sha1('blob <len>\\0' + content)），下载后校验内容与预期一致。"""
    h = hashlib.sha1()
    h.update(b'blob ' + str(len(content)).encode('ascii') + b'\x00')
    h.update(content)
    return h.hexdigest()


def local_reuse_repos(cwd):
    """额外复用本地 Git 对象的仓库目录（按内容寻址，同名内容 SHA 一致，可直接搬入当前仓库）。

    优先级：环境变量 HUB_REUSE_REPOS（冒号分隔）> 默认清单 EXTRA_REUSE_REPOS_DEFAULT；只保留 .git 存在的目录。
    """
    env = os.environ.get('HUB_REUSE_REPOS')
    candidates = env.split(os.pathsep) if env else list(EXTRA_REUSE_REPOS_DEFAULT)
    repos = []
    seen = set()
    for d in candidates:
        d = os.path.expanduser((d or '').strip())
        if not d or d in seen:
            continue
        seen.add(d)
        git_dir = os.path.join(d, '.git')
        if os.path.isdir(git_dir) or os.path.isfile(git_dir):
            repos.append(d)
    return repos


def raw_file_url(tag, path):
    """raw.githubusercontent.com 的按文件直链（路径逐段 URL 编码，保留 '/' 分隔符）。"""
    return RAW_BASE + '/{}/{}'.format(tag, urllib.parse.quote(path, safe='/'))


def git_mktree(lines):
    payload = ''.join(lines)
    return git(['mktree'], input_bytes=payload.encode('utf-8')).stdout.decode('ascii').strip()


def local_latest_tag(cwd=None):
    """main 分支可到达的最新 tag（按版本号排序取最大）。"""
    tags = git_stdout(['tag', '--merged', MAIN_BRANCH], cwd=cwd) if git(['rev-parse', '--verify', MAIN_BRANCH], cwd=cwd, check=False).returncode == 0 else ''
    if not tags:
        return None
    ordered = sorted(tags.split('\n'), key=_version_key)
    return ordered[-1] if ordered else None


def _version_key(tag):
    parts = re.split(r'[^0-9]+', tag or '')
    nums = [int(p) for p in parts if p.isdigit()]
    return nums + [tag or '']


def materialize_blobs(entries, token, reuse_dir=None, tag=None, cwd=None):
    """确保每个 blob 内容可用。返回 (reused, downloaded, missing) 计数。

    先在本仓库 .git 里找，再去环境变量 HUB_REUSE_REPOS 指定的额外本地仓库复用同 SHA 的 blob 搬进本仓库；
    剩下的缺失 blob：无 token 走 raw.githubusercontent.com（绕开匿名 API 限流），有 token 走 /git/blobs（base64）。
    reuse_dir 为 None 时把缺失 blob 写入本机 .git（真实同步）；
    指定目录时把缺失 blob 的原始内容写到该目录（--dry-run 验证用，不碰 .git）。
    """
    reused = 0
    shas = [sha for _path, sha, _mode in entries]
    present = git_objects_exist(shas, cwd=cwd)

    # 复用本地其它仓库的 Git 对象：命中就把 blob 内容搬进当前仓库，一并计入 reused
    for repo in local_reuse_repos(cwd):
        still_missing = [s for s in shas if s not in present]
        if not still_missing:
            break
        extra = git_objects_exist(still_missing, cwd=repo)
        for sha in sorted(extra):
            git_hash_object(git_cat_blob(sha, cwd=repo), cwd=cwd)
            present.add(sha)
            reused += 1

    missing = []
    for _path, sha, _mode in entries:
        if sha in present:
            reused += 1
        else:
            missing.append((_path, sha, _mode))

    def _fetch(item):
        _path, sha, _mode = item
        if token:
            raw = http_get(API_BASE + '/git/blobs/{}'.format(sha), token)
            data = json.loads(raw.decode('utf-8', 'replace'))
            content = base64.b64decode(data['content'])
        else:
            content = http_get(raw_file_url(tag, _path), token)
        if git_blob_sha(content) != sha:
            raise RuntimeError('blob 内容校验失败 {}：期望 {} 实际 {}'.format(_path, sha, git_blob_sha(content)))
        return sha, content

    downloaded = 0
    if missing:
        with concurrent.futures.ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
            for sha, content in pool.map(_fetch, missing):
                if reuse_dir is None:
                    git_hash_object(content, cwd=cwd)
                else:
                    with open(os.path.join(reuse_dir, sha), 'wb') as fh:
                        fh.write(content)
                downloaded += 1
    return reused, downloaded, missing


def build_tree_object(entries, token, tag, cwd):
    """把整棵树写进 .git（复用 + 下载缺失），再用 mktree 产出树对象 sha。"""
    _reused, _downloaded, _missing = materialize_blobs(entries, token, tag=tag, cwd=cwd)
    lines = []
    for path, sha, mode in entries:
        lines.append('{} blob {}\t{}\n'.format(mode, sha, path))
    return git_mktree(lines)


def windows_keyword_files(changed_files, cwd):
    """在 changed_files 里筛出内容含 Windows 专属关键词的文件（跳过二进制）。"""
    hits = []
    for rel in changed_files:
        abs_path = os.path.join(cwd, rel)
        if not os.path.isfile(abs_path):
            continue
        try:
            with open(abs_path, 'rb') as fh:
                data = fh.read()
            text = data.decode('utf-8', 'replace')
        except OSError:
            continue
        if '\x00' in text:
            continue
        matched = [kw for kw in WINDOWS_KEYWORDS if re.search(re.escape(kw) if '\\' in kw else kw, text, re.IGNORECASE)]
        if matched:
            hits.append((rel, matched))
    return hits


def build_report(*, token, old_tag, new_tag, conflicts, win_files, verify, snapshot_commit, dry_run, cwd):
    now = datetime.now(timezone.utc).astimezone().isoformat(timespec='seconds')
    lines = [
        '# 上游同步报告（macOS 移植）',
        '',
        '- 生成时间：{}'.format(now),
        '- 上游仓库：{}/{}'.format(REPO_OWNER, REPO_NAME),
        '- 同步前 main tag：{}'.format(old_tag or '（无）'),
        '- 目标 tag：{}'.format(new_tag),
        '- 提交快照：{}'.format(snapshot_commit or '（未执行）'),
        '- 模式：{}'.format('dry-run（未写 git）' if dry_run else '真实同步'),
        '',
    ]
    lines.append('## 一、冲突文件')
    if conflicts:
        lines.append('合并 main 时出现 {} 个冲突，需人工解决：'.format(len(conflicts)))
        lines.append('')
        for f in conflicts:
            lines.append('- `{}`'.format(f))
    else:
        lines.append('无冲突。')
    lines.append('')

    lines.append('## 二、上游新增/改动中含 Windows 专属关键词的文件')
    if win_files:
        lines.append('这些文件疑似 Windows 专属逻辑，macOS 移植时需要逐个人工核对：')
        lines.append('')
        for rel, kws in win_files:
            lines.append('- `{}`：{}'.format(rel, '、'.join(sorted(set(kws))[:6])))
    else:
        lines.append('未发现含 Windows 专属关键词的改动文件。')
    lines.append('')

    lines.append('## 三、自动验证（无冲突时）')
    if conflicts:
        lines.append('存在冲突，跳过自动验证。解决冲突后请手动跑：`node --check`、`npm test`、`node scripts/audit-public.js`。')
    elif verify:
        for label, status, tail in verify:
            lines.append('- **{}**：{}'.format(label, status))
            if tail:
                lines.append('')
                lines.append('  ```')
                lines.extend('  ' + line for line in tail)
                lines.append('  ```')
    else:
        lines.append('未执行（dry-run 模式）。')
    lines.append('')
    return '\n'.join(lines) + '\n'


def run_verification(cwd, changed_files):
    """无冲突时自动跑三项验证，返回 [(label, status, tail_lines), ...]。"""
    results = []
    # 1) node --check 逐个改动的 .js 文件
    js_files = [f for f in changed_files if f.endswith(('.js', '.cjs', '.mjs')) and os.path.isfile(os.path.join(cwd, f))]
    if js_files:
        fails = []
        for f in js_files:
            p = run(['node', '--check', f], cwd=cwd, check=False)
            if p.returncode != 0:
                fails.append((f, p.stderr.decode('utf-8', 'replace').strip()[:300]))
        results.append(('node --check（{} 个 JS 文件）'.format(len(js_files)),
                        '通过' if not fails else '失败 {} 个'.format(len(fails)),
                        ['{}：{}'.format(f, err) for f, err in fails][:10]))
    else:
        results.append(('node --check', '跳过（无改动 JS 文件）', []))
    # 2) npm test
    p = run(['npm', 'test'], cwd=cwd, check=False)
    results.append(('npm test', '通过' if p.returncode == 0 else '失败（退出码 {}）'.format(p.returncode),
                    _tail(p, 12)))
    # 3) audit-public
    p = run(['node', 'scripts/audit-public.js'], cwd=cwd, check=False)
    results.append(('node scripts/audit-public.js', '通过' if p.returncode == 0 else '失败（退出码 {}）'.format(p.returncode),
                    _tail(p, 12)))
    return results


def _tail(proc, n):
    out = (proc.stdout or b'') + b'\n' + (proc.stderr or b'')
    lines = out.decode('utf-8', 'replace').strip().split('\n')
    return lines[-n:] if lines else []


def do_check(token, cwd):
    upstream = latest_release_tag(token)
    local = local_latest_tag(cwd)
    log('上游最新 release tag：{}'.format(upstream))
    log('本机 main 最新 tag：{}'.format(local or '（无）'))
    if local == upstream:
        print('✅ 已是最新：本机 main 与上游均为 {}，无需同步。'.format(upstream))
        return 0
    print('🔄 发现更新：本机 {} → 上游 {}。运行 `python3 scripts/sync-upstream-mac.py --tag {}` 同步。'.format(local, upstream, upstream))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description='AI Hub 上游一键同步（macOS 移植）')
    parser.add_argument('--check', action='store_true', help='只读对比上游与本机 tag，不写任何 git 历史')
    parser.add_argument('--tag', help='同步到指定 tag（默认取最新 release）')
    parser.add_argument('--dry-run', action='store_true', help='只演练：拉树/下载但不写 git 历史')
    parser.add_argument('--no-verify', action='store_true', help='同步后跳过 node --check / npm test / audit')
    args = parser.parse_args(argv)

    cwd = git(['rev-parse', '--show-toplevel']).stdout.decode().strip()
    token = detect_token()
    log('GitHub token：{}'.format('gh/环境变量' if token else '无（匿名）'))

    if args.check:
        return do_check(token, cwd)

    target_tag = args.tag or latest_release_tag(token)
    local = local_latest_tag(cwd)
    if local == target_tag:
        print('✅ 本机 main 已是 {}，无需重复同步（用 --force 或先确认目标 tag）。'.format(target_tag))
        # 不提供 --force；保持幂等，避免误重复提交
        return 0

    if not args.dry_run:
        current = git_stdout(['branch', '--show-current'], cwd=cwd)
        if current != PORT_BRANCH:
            print('❌ 真实同步必须在 {} 分支上运行（当前是 {}）。请先 git checkout {}。'.format(PORT_BRANCH, current, PORT_BRANCH))
            return 2
        if git_stdout(['status', '--porcelain'], cwd=cwd).strip():
            print('❌ 工作区不干净，请先提交或暂存改动，再运行同步。')
            return 2

    log('目标 tag：{}（本机 {}）'.format(target_tag, local or '无'))
    commit_sha = resolve_tag_commit(token, target_tag)
    log('目标 commit：{}'.format(commit_sha))
    entries = fetch_tree_recursive(token, commit_sha)
    log('源码树：{} 个文件'.format(len(entries)))

    if args.dry_run:
        with tempfile.TemporaryDirectory() as tmp:
            reused, downloaded, missing = materialize_blobs(entries, token, reuse_dir=tmp, tag=target_tag, cwd=cwd)
            print('dry-run：{} 个文件，复用本机 {} 个，需下载 {} 个'.format(len(entries), reused, downloaded))
            # 不写 .git，也不建树/提交/合并
        return 0

    # —— 真实同步 ——
    log('把缺失 blob 写入本机 .git 并复用已有对象…')
    tree_sha = build_tree_object(entries, token, target_tag, cwd)
    parent = git_stdout(['rev-parse', MAIN_BRANCH], cwd=cwd)
    snapshot = git_stdout(['commit-tree', tree_sha, '-p', parent, '-m',
                           'upstream: {}/{} {}'.format(REPO_OWNER, REPO_NAME, target_tag)], cwd=cwd)
    git(['update-ref', 'refs/heads/{}'.format(MAIN_BRANCH), snapshot], cwd=cwd)
    git(['tag', '-f', target_tag, snapshot], cwd=cwd)
    log('main 已提交快照 {} 并打 tag {}'.format(snapshot, target_tag))

    backup = 'backup/mac-before-{}'.format(target_tag)
    git(['branch', '-f', backup, 'HEAD'], cwd=cwd)
    log('已在 {} 上建备份分支 {}'.format(PORT_BRANCH, backup))

    merge = git(['merge', MAIN_BRANCH, '--no-edit'], cwd=cwd, check=False)
    conflicts = []
    if merge.returncode != 0:
        status = git_stdout(['status', '--porcelain'], cwd=cwd)
        conflicts = sorted({line[3:] for line in status.split('\n') if line[:2] in ('UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD') and line[3:]})
        log('合并出现冲突（{} 个文件），继续生成报告…'.format(len(conflicts)))
    else:
        log('合并 main 无冲突。')

    # 计算上游改动文件（旧 main 快照 → 新 main 快照），用于 Windows 关键词扫描
    changed = git_stdout(['diff', '--name-only', parent, snapshot], cwd=cwd).split('\n')
    changed = [f for f in changed if f]
    win_files = windows_keyword_files(changed, cwd)

    verify = None
    if not conflicts and not args.no_verify:
        verify = run_verification(cwd, changed)

    report = build_report(token=token, old_tag=local, new_tag=target_tag, conflicts=conflicts,
                          win_files=win_files, verify=verify, snapshot_commit=snapshot,
                          dry_run=False, cwd=cwd)
    with open(os.path.join(cwd, REPORT_PATH), 'w', encoding='utf-8') as fh:
        fh.write(report)

    summary = '同步 {} 完成：main={} 冲突={} 上游Windows文件={}'.format(
        target_tag, snapshot[:8], len(conflicts), len(win_files))
    if conflicts:
        summary += '（存在冲突，见 .mac-port/sync-report.md）'
    elif verify:
        ok = all(v[1] == '通过' for v in verify)
        summary += '（验证{}）'.format('通过' if ok else '有失败项')
    print('📌 ' + summary)
    print('报告：{}'.format(REPORT_PATH))
    return 0 if not conflicts else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print('中断。', file=sys.stderr)
        sys.exit(130)
    except Exception as exc:  # noqa: BLE001
        print('❌ 同步失败：{}'.format(exc), file=sys.stderr)
        sys.exit(1)
