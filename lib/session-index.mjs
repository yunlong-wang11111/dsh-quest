// session-index.mjs —— 工作区会话索引（2026-12-02）
//
// 背景：DSH 的 session/list 是全量接口（没有按工作区过滤的参数），会话数涨到近万个后一次要 35 秒，
// 且随会话数线性变慢；quest 里"本工作区有哪些会话、谁最新"这类问题原本都靠它。
//
// 事实：DSH 把会话按"项目目录"分目录存盘——
//   <dshHome>/sessions/<projectKey(cwd)>/<sessionId>/session.v4.jsonl.zstd
// 目录名可由 cwd 直接算出（规则照搬 DSH 的 dsh-session-persistence-jsonl，2026-12-02 用
// 3861 个会话的头帧逐一核对，0 个不一致）。所以读一个目录（毫秒级）就等价于
// "session/list 里 cwd 属于本工作区的那些会话"。
//
// 索引给不出的信息（仍需走 session/list）：running、标题、parentSessionId、archived 标记。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 一个会话目录里可能出现的日志文件名（新格式在前）
export const SESSION_LOG_FILES = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd'];
const BARE_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;   // DSH 原生子代理的会话目录（无 session- 前缀）
/** 这个会话 id 是不是 DSH 原生子代理（裸 UUID）。子代理会话不能当收件人。 */
export const isSubagentId = (id) => BARE_UUID.test(String(id ?? ''));

/** DSH 的 projectKey(cwd)：项目目录名。逐字符规则——
 *  分隔符 / \ : 折成 '-'（连续的并成一个）；[A-Za-z0-9._-] 原样；其余（含 '~'、中文、空格…）写成 ~XXXX（四位大写十六进制，按 UTF-16 码元）；
 *  开头的 '-' 去掉（空则为 root）；截到 251 个字符；两端包 "--"。 */
export function projectKey(cwd) {
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/** quest 的 wsKey → 项目目录名。wsKey 里盘符冒号已去掉、分隔符已折成 '-'（但连续的没合并），这里只补字符编码。 */
export function dirNameOfKey(wsKey) {
  const s = String(wsKey ?? '');
  let readable = '';
  for (let i = 0; i < s.length; i++) {
    const ch = String.fromCharCode(s.charCodeAt(i));
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) readable += ch;
    else readable += '~' + s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/** 项目目录名 → 近似可读的路径（只用于报错信息；'-' 无法还原成 ':' 还是 '\'）。 */
export function decodeDirName(dir) {
  const inner = String(dir ?? '').replace(/^--/, '').replace(/--$/, '');
  return inner.replace(/~([0-9A-F]{4})/g, (_, h) => {
    try { return String.fromCharCode(parseInt(h, 16)); } catch { return _; }
  });
}

/**
 * 建一个索引。wsKeyOf 由调用方传入（与服务端的归一化规则保持同一份）。
 * 返回 { root, usable, dirs, sessions, dirOfSession }。
 */
export function createSessionIndex({ dshHome, wsKeyOf, log = () => {} }) {
  const rootOf = () => path.join(String((typeof dshHome === 'function' ? dshHome() : dshHome) || '').trim() || path.join(os.homedir(), '.dsh'), 'sessions');
  let rootCheckedAt = 0;
  let rootOk = false;
  let rootLoggedAt = 0;

  /** 会话根目录读得到（= DSH 的数据目录配置正确）。读不到时 10 分钟后再试，日志 10 分钟最多一条。 */
  function usable() {
    if (rootOk) return true;
    const now = Date.now();
    if (now - rootCheckedAt < 10 * 60000) return false;
    rootCheckedAt = now;
    try { rootOk = fs.statSync(rootOf()).isDirectory(); } catch { rootOk = false; }
    if (!rootOk && now - rootLoggedAt > 10 * 60000) { rootLoggedAt = now; log(`工作区会话索引不可用：读不到 ${rootOf()}（检查配置 dshHome）；相关逻辑退回全量 session/list`); }
    return rootOk;
  }

  /** 某工作区（按 wsKey）实际存在哪些项目目录。候选：常规名、尾分隔符变体（cwd 以 \ 结尾时目录名多一个 '-'）、
   *  连续分隔符合并变体、Windows 盘符形态 ↔ /mnt 形态；按大小写不敏感匹配（Windows 路径不分大小写）。 */
  function dirs(wsKey) {
    if (!usable()) return [];
    const k = String(wsKey ?? '');
    const forms = new Set([k, k.replace(/-+/g, '-')]);
    for (const f of [...forms]) {
      let m = f.match(/^([A-Za-z])-(.*)$/s);
      if (m) forms.add(`mnt-${m[1].toLowerCase()}-${m[2]}`);
      m = f.match(/^-?mnt-([a-zA-Z])-(.*)$/s);
      if (m) forms.add(`${m[1].toUpperCase()}-${m[2]}`);
    }
    const want = new Set();
    for (const f of forms) { if (!f) continue; want.add(dirNameOfKey(f)); want.add(dirNameOfKey(f + '-')); }
    let names;
    try { names = fs.readdirSync(rootOf()); } catch { rootOk = false; return []; }
    const byLower = new Map();
    for (const n of names) if (n.startsWith('--')) byLower.set(n.toLowerCase(), n);
    const out = [];
    for (const w of want) { const hit = byLower.get(w.toLowerCase()); if (hit && !out.includes(hit)) out.push(hit); }
    return out;
  }

  /** 该工作区的全部会话：[{sessionId, updatedAt, sizeBytes, dshDir, sub}]，按最后更新时间倒序。不调 session/list。
   *  子目录有两种命名：session-<uuid>（普通会话）和裸 <uuid>（DSH 原生子代理的会话，日志头 origin=subagent，
   *  id 本身就没有前缀——实测大型工作区 2844 个会话里有 425 个是这种，占该区日志约 40%）。后者标 sub=true。 */
  function sessions(wsKey) {
    const out = [];
    for (const dir of dirs(wsKey)) {
      let ents;
      try { ents = fs.readdirSync(path.join(rootOf(), dir), { withFileTypes: true }); } catch { continue; }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        const sub = !ent.name.startsWith('session-');
        if (sub && !BARE_UUID.test(ent.name)) continue;
        const sdir = path.join(rootOf(), dir, ent.name);
        let updatedAt = 0;
        let sizeBytes = 0;
        for (const f of SESSION_LOG_FILES) {
          try {
            const st = fs.statSync(path.join(sdir, f));
            if (st.mtimeMs >= updatedAt) { updatedAt = st.mtimeMs; sizeBytes = st.size; }   // 同一次 stat 顺带取体量（导出定预算用）
          } catch {}
        }
        if (!updatedAt) { try { updatedAt = fs.statSync(sdir).mtimeMs; } catch { continue; } }
        out.push({ sessionId: ent.name, updatedAt, sizeBytes, dshDir: dir, sub });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 某会话存在与否、在哪个项目目录（扫一遍会话根，每个项目目录一次 stat）。找不到返回 ''。 */
  function dirOfSession(sid) {
    const id = String(sid ?? '');
    if (!usable()) return '';
    if (!/^session-[\w.-]+$/.test(id) && !BARE_UUID.test(id)) return '';   // 会话 id 只可能是这两种形状（防路径拼接）
    const root = rootOf();
    let ents;
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { rootOk = false; return ''; }
    for (const ent of ents) {
      if (!ent.isDirectory() || !ent.name.startsWith('--')) continue;
      try { if (fs.statSync(path.join(root, ent.name, id)).isDirectory()) return ent.name; } catch {}
    }
    return '';
  }

  return { root: rootOf, usable, dirs, sessions, dirOfSession };
}
