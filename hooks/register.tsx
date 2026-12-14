import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginState, Register, RenderChildren, RenderElement } from 'claude-code'

// Named from the state contract, so the module never imports the file that declares it.
type OneLinerState = PluginState['oneliner']
type GitState = OneLinerState['git']
type DevState = OneLinerState['dev']
type LimitState = OneLinerState['limit']
type CacheState = OneLinerState['cache']
type ContextState = OneLinerState['context']
type NextState = OneLinerState['next']
type AgentsState = OneLinerState['agents']
type UpgradeState = OneLinerState['upgrade']
type Brief = NonNullable<OneLinerState['brief']>
type DiffView = NonNullable<OneLinerState['diffView']>
type HandoffStep = NonNullable<OneLinerState['handoffStep']>
type FileStat = NonNullable<GitState['stats']>[number]
type Helper = AgentsState['helpers'][number]
type UpgradeQuestion = UpgradeState['questions'][number]

/**
 * One day of the work report, in local time: what Claude did and what it would have cost on the API.
 * Saved per year in $.store (`report:2026`), keyed by `MM-DD`.
 */
type ReportDay = {
  /** Typed prompts that finished with an answer. */
  tasks: number
  /** How long Claude worked on them: the main turns' real length, in ms. */
  aiMs: number
  /** What the work cost at API prices, as Claude Code prices each response (helpers included). */
  usd: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** The tokens weighted by their API price ratios (input 1, output 5, cache write 1.25 or 2, cache read 0.1). */
  weighted: number
  /** Conversations worked in that day, by their first launch. */
  sessions: number[]
  /** By model: its tasks, its cost, (since v1.0.10) its tokens, helpers' included, and (since v1.0.16) its AI time in ms. */
  models: Record<string, { tasks: number; usd: number; tokens?: number; ms?: number }>
  projects: Record<string, number>
  /** Tokens by project, helpers' included (since v1.0.10). */
  projectTokens?: Record<string, number>
  /** AI time by local hour of the day, 24 entries in ms (since v1.0.16). */
  hours?: number[]
  /** The longest single task's AI time, in ms (since v1.0.16). */
  longestMs?: number
}

const CACHE_TTL_MIN = 60 // subscription default
const CACHE_TTL_OVERAGE_MIN = 5 // extra usage / reported 5m
// Keep warm (60-minute cache only): one short ping this many minutes before the cache runs out,
// at most KEEP_WARM_MAX times (about as many hours), so a forgotten session stops on its own.
const KEEP_WARM_LEAD_MIN = 5
const KEEP_WARM_MAX = 8
const KEEP_WARM_TEXT = 'Keep-alive ping from OneLiner to keep the prompt cache warm. Reply with only "ok". Do not use any tools.'
const LIMIT_WARN_PCT = 90 // popup
// Strip colors. Limit: ≤70 green, 71–85 yellow, ≥86 red.
const LIMIT_YELLOW_PCT = 71
const LIMIT_RED_PCT = 86
// Cache time, as a share of the cache lifetime (60m → ≥30m green, 15–29m yellow, <15m red).
const CACHE_GREEN_SHARE = 0.5
const CACHE_RED_SHARE = 0.25
// Context window: ≤49 green, 50–70 yellow, ≥71 red (+ Compact).
const CONTEXT_YELLOW_PCT = 50
const CONTEXT_RED_PCT = 71
// Below this a handoff saves little: the conversation is still small enough to carry on, or to compact cheaply.
const HANDOFF_MIN_CTX_PCT = 25
// Cache running out: offer Compact only from this context fill; below it, letting the cache rebuild is cheaper.
const CACHE_COMPACT_MIN_PCT = 30
// Model-switch hint on the cache segment: wide strips, warm cache, big context only.
const SWITCH_HINT_COLS = 110
const SWITCH_HINT_TOKENS = 100_000
// Cache read %: ≥50 green, 20–49 yellow, <20 red.
const READ_GREEN_PCT = 50
const READ_RED_PCT = 20
const BRIEF_GAP_HOURS = 6
const FAST_TICK_MS = 15_000 // only while the 5m cache applies
const TICK_MS = 60_000 // cache + limit countdowns, limit %, dev probe; git every 2nd tick
const BRIEF_PANE = 'oneliner-brief'
const LIMITS_PANE = 'oneliner-limits'
const DIFF_PANE = 'oneliner-diff'
const UPGRADE_PANE = 'oneliner-upgrade'
const REPORT_PANE = 'oneliner-report'
const SMART_MODEL = 'claude-sonnet-5-5' // the brief, the handoff note, commit and PR texts, ideas off the cache (effort low)
// "✦ 3 more ideas" leaves the cached conversation for SMART_MODEL when the 5h limit is this full,
// or the cache has less than this share of its lifetime left (or is cold).
const IDEAS_SMART_LIMIT_PCT = 80
const IDEAS_SMART_CACHE_SHARE = 0.1
const HANDOFF_FILES = [
  '.claude/handoff.md', 'Current.md', 'CURRENT.md', 'HANDOFF.md',
  'handsoff/CURRENT.md', 'handoff/CURRENT.md', 'docs/handoff.md',
]

const git = atom({ plugin: 'oneliner', key: 'git' } as const, {
  isRepo: false, branch: '', changed: 0, ahead: 0, behind: 0, hasUpstream: false, conflicts: 0, operation: null,
})
const dev = atom({ plugin: 'oneliner', key: 'dev' } as const, { port: null, status: 'none', error: null })
const limit = atom({ plugin: 'oneliner', key: 'limit' } as const, {
  percent: null, resetsAt: null, warnedFor: null, isOverage: false,
  samples: [], forecastWarnedFor: null, weekPercent: null, weekResetsAt: null,
} as LimitState)
const cache = atom({ plugin: 'oneliner', key: 'cache' } as const, { lastTurnAt: null, readPercent: null, reportedTtl: null, resetReason: null } as CacheState)
const context = atom({ plugin: 'oneliner', key: 'context' } as const, { percent: null, tokens: null, window: null } as ContextState)
const nextSteps = atom({ plugin: 'oneliner', key: 'next' } as const, {
  isOpen: false, fromAnswer: [], ai: [], aiGrades: [], optionGrades: [], aiStatus: 'idle', aiVia: null, answerTail: '', view: 'main', model: null,
} as NextState)
const remoteSeen = atom({ plugin: 'oneliner', key: 'remoteSeen' } as const, null as string | null)
const isWritingHandoff = atom({ plugin: 'oneliner', key: 'isWritingHandoff' } as const, false)
const rowAsk = atom({ plugin: 'oneliner', key: 'rowAsk' } as const, null as { text: string; options: string[] } | null)
const handoffStep = atom({ plugin: 'oneliner', key: 'handoffStep' } as const, null as HandoffStep | null)
const demo = atom({ plugin: 'oneliner', key: 'demo' } as const, null as string | null)
const hidden = atom({ plugin: 'oneliner', key: 'hidden' } as const, [] as string[])
const stripMenu = atom({ plugin: 'oneliner', key: 'isStripMenuOpen' } as const, false)
const isChangesOpen = atom({ plugin: 'oneliner', key: 'isChangesOpen' } as const, false)
const devPicker = atom({ plugin: 'oneliner', key: 'devPicker' } as const, null as { isTyping: boolean } | null)
const diffView = atom({ plugin: 'oneliner', key: 'diffView' } as const, null as DiffView | null)
const reportTab = atom({ plugin: 'oneliner', key: 'reportTab' } as const, 'week' as 'today' | 'week' | 'month' | 'year')
const reportBy = atom({ plugin: 'oneliner', key: 'reportBy' } as const, 'tasks' as 'tasks' | 'tokens') // what the report's rows count
const reportOffset = atom({ plugin: 'oneliner', key: 'reportOffset' } as const, 0) // periods back (← →)
const UPGRADE_IDLE: UpgradeState = { stage: 'idle', original: '', questions: [], rewrite: '', added: [], via: null, error: null }
const upgrade = atom({ plugin: 'oneliner', key: 'upgrade' } as const, UPGRADE_IDLE)
const AGENTS_IDLE: AgentsState = { cap: null, model: 'same', isCustom: false, isOpen: false, helpers: [] }
const agents = atom({ plugin: 'oneliner', key: 'agents' } as const, AGENTS_IDLE)
const now = atom({ plugin: 'oneliner', key: 'now' } as const, 0)
const brief = atom({ plugin: 'oneliner', key: 'brief' } as const, null)
const isShipping = atom({ plugin: 'oneliner', key: 'isShipping' } as const, false)

type Engine = EngineInterface
/** Per project: what a brief needs when you come back (your last asks, how Claude's last answer ended). */
type Stored = { lastAt: number; prompts: string[]; cacheAt?: number; answerTail?: string; options?: string[] }
type BriefCache = { forAt: number; goal: string | null; done: string | null; next: string[] }
const briefCacheKey = (cwd: string) => `briefSummary:${cwd.toLowerCase()}`

const isWindows = (cwd: string) => /^[A-Za-z]:[\\/]/.test(cwd)
const storeKey = (cwd: string) => `brief:${cwd.toLowerCase()}`

// ── handoff parsing ─────────────────────────────────────────────

/**
 * Picks the "where we left off" lines out of a handoff/Current.md file.
 * Returns at most 3 short lines, most important first; [] hides the row.
 */
function pickOpenItems(markdown: string): string[] {
  const lines = markdown.split('\n')
  const isHeading = (l: string) => /^#{1,4}\s/.test(l)
  const wanted = /^#{1,4}\s*(?:exact\s+)?(?:next|open items|to ?do|pending|remaining|in progress)/i
  const topItem = /^(?:\d+[.)]|[-*•])\s+(?:\[ \]\s*)?(.+)$/ // unindented: sub-points stay out
  const out: string[] = []

  // 1. Items under a "Next / Exact Next Actions / Open items / TODO / Pending" heading.
  for (let i = 0; i < lines.length && out.length < 3; i++) {
    if (!wanted.test(lines[i] ?? '')) continue
    for (let j = i + 1; j < lines.length && !isHeading(lines[j] ?? '') && out.length < 3; j++) {
      const m = topItem.exec(lines[j] ?? '')
      if (m?.[1]) out.push(m[1])
    }
  }
  // 2. Unchecked tasks anywhere: "- [ ] …".
  if (out.length === 0) {
    for (const l of lines) {
      const m = /^\s*[-*]\s+\[ \]\s+(.+)$/.exec(l)
      if (m?.[1] && out.length < 3) out.push(m[1])
    }
  }
  // 3. Dated-log handoffs: the first "Next …" sentence.
  if (out.length === 0) {
    const m = /(?:^|\s)(Next\b[^.\n]{10,160})/m.exec(markdown)
    if (m?.[1]) out.push(m[1])
  }
  return out.map(t => shortLabel(t, 90))
}

/** Reads the most recently edited handoff file of the project. */
async function newestHandoff($: Engine, cwd: string, files = HANDOFF_FILES): Promise<string | null> {
  let newest: { path: string; mtimeMs: number } | null = null
  for (const file of files) {
    const path = `${cwd}/${file}`
    try {
      if (!(await $.fs.exists(path))) continue
      const { mtimeMs } = await $.fs.stat(path)
      if (!newest || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs }
    } catch {}
  }
  return newest?.path ?? null
}

async function readHandoff($: Engine, cwd: string): Promise<string[]> {
  const path = await newestHandoff($, cwd)
  if (!path) return []
  try { return pickOpenItems(String(await $.fs.read(path))) } catch { return [] }
}

/** The open work from a compaction summary: bullets under its "Pending Tasks" / "Next Step" section. */
function summaryItems(summary: string): string[] {
  const lines = summary.split('\n')
  const section = /^\s*(?:\d+\.\s*|#{1,4}\s*)?(?:pending tasks|next steps?|optional next step)\b/i
  const nextSection = /^(?:\d+\.\s+[A-Z][^\n]*:\s*|#{1,4}\s.*)$/
  const start = lines.findIndex(l => section.test(l))
  if (start < 0) return []
  const out: string[] = []
  for (const l of lines.slice(start + 1)) {
    if (nextSection.test(l)) break
    const m = /^\s{0,3}[-*•]\s+(.+)$/.exec(l)
    if (m?.[1]) out.push(m[1].replace(/\*\*/g, '').replace(/:\s*$/, ''))
    if (out.length >= 3) break
  }
  return out.map(t => shortLabel(t, 90))
}

// ── /handoff: update YOUR handoff file from the conversation ────

const HANDOFF_BACKUP = '.claude/handoff-backup.md'

/** After a handoff: /clear, and optionally start the fresh conversation from the handoff file. */
async function clearAfterHandoff($: Engine, name: string, isContinuing: boolean) {
  await update($, handoffStep, () => null)
  try {
    await $.command.run({ command: 'clear' })
  } catch {
    void $.prompt.fill({ text: '/clear', mode: 'replace' })
    return void $.ui.toast('Press Enter to clear; then ask Claude to continue from the handoff.', { timeoutMs: 8000 })
  }
  if (!isContinuing) return
  // Sent as your own words (no plugin frame). The ./ path keeps a fresh conversation from guessing
  // another one; it reports and proposes, and you confirm, since a handoff can misread the next step.
  const text = `Read ./${name.replace(/\\/g, '/')} and then tell me briefly where we left off and propose the next steps. Don't start any work until I confirm which step to take.`
  try { await $.prompt.submit({ text, asUser: true }) } catch { void $.prompt.fill({ text, mode: 'replace' }) }
}

/** The draft from the strip's Write button: saved (the previous copy kept), then Clear & continue / Clear is offered. */
async function saveHandoff($: Engine, cwd: string) {
  const step = await read($, handoffStep)
  if (!step || step.stage !== 'draft') return
  try {
    if (step.previous) await $.fs.write(`${cwd}/${HANDOFF_BACKUP}`, step.previous)
    await $.fs.write(step.path, step.text)
  } catch {
    await update($, handoffStep, () => null)
    return void $.ui.toast(`Couldn't write ${step.path}`, { timeoutMs: 8000 })
  }
  await update($, handoffStep, (): HandoffStep => ({ stage: 'saved', path: step.path, name: step.name }))
}

async function writeHandoff($: Engine, cwd: string) {
  if (await read($, isWritingHandoff)) return
  // Your own file (the mod's auto note doesn't count); none yet → a new HANDOFF.md.
  const existing = await newestHandoff($, cwd, HANDOFF_FILES.filter(f => f !== '.claude/handoff.md'))
  const path = existing ?? `${cwd}/HANDOFF.md`
  const name = path.slice(cwd.length + 1)
  const before = existing ? String(await $.fs.read(existing)) : ''
  await update($, isWritingHandoff, () => true)
  $.ui.toast(`Writing ${name} from the conversation…`)
  try {
    const ask = before
      ? `Update the project's handoff document so another session or AI agent can continue this work. Current ${name}:\n<<<\n${before}\n>>>\nRewrite it with everything this conversation changed: completed work, decisions, open issues and the exact next actions. Keep its structure, headings, tone and language; keep what is still true, remove what no longer is. Reply with the complete updated file only, starting with its first line: no commentary, no chat, no code fences.`
      : 'Write a handoff document (Markdown) of this conversation, so a fresh session can pick it up. Any conversation counts, coding or not: never refuse, never answer in chat. Start with "# Handoff", then: "## Topic" (what this conversation is about), "## Current state" (what was done or found), "## Decisions", "## Open questions", "## Next steps" (numbered; "None" when there are none). Concrete, current, no commentary, no code fences.'
    const r = await $.model.fork({ prompt: ask })
    if (!r.isAnswered) {
      return $.ui.toast(r.reason === 'nothing-to-fork'
        ? `Couldn't write ${name} yet: send one message in this session first, then try again`
        : `Couldn't write ${name}: the model gave no answer (${r.reason})`, { timeoutMs: 8000 })
    }
    if (!r.text.trim()) return $.ui.toast(`Couldn't write ${name}: the model gave no answer`)
    const after = r.text.trim().replace(/^```(?:markdown|md)?\n|\n```$/g, '') + '\n'
    // A document starts with a heading (or, for an update, the old file's first line); anything else is a chat reply.
    const firstLine = (t: string) => t.trimStart().split('\n')[0]?.trim() ?? ''
    if (!/^#/.test(firstLine(after)) && !(before && firstLine(after) === firstLine(before))) {
      return $.ui.toast(`The model answered instead of writing ${name}. Try again, or ask Claude to write it.`, { timeoutMs: 8000 })
    }
    const { added, removed } = lineDiff(before, after)
    // Asked in a row under the strip, not a dialog: Write / Cancel, then Clear & continue / Clear.
    await update($, handoffStep, (): HandoffStep => ({ stage: 'draft', path, name, text: after, previous: before, added, removed, isNew: !existing }))
  } finally {
    await update($, isWritingHandoff, () => false)
  }
}

/** Lines only in `after` (added) and only in `before` (removed); good enough for a summary. */
function lineDiff(before: string, after: string): { added: number; removed: number } {
  const count = (text: string) => {
    const m = new Map<string, number>()
    for (const l of text.split('\n')) if (l.trim()) m.set(l, (m.get(l) ?? 0) + 1)
    return m
  }
  const a = count(before)
  const b = count(after)
  let added = 0
  let removed = 0
  for (const [l, n] of b) added += Math.max(0, n - (a.get(l) ?? 0))
  for (const [l, n] of a) removed += Math.max(0, n - (b.get(l) ?? 0))
  return { added, removed }
}

// ── git ─────────────────────────────────────────────────────────

/** The folder git runs in, found once per project root. */
let gitFolder: { root: string; dir: string } | null = null
// The folder the session started in: git's fallback while Claude Code has no root to report yet
// (a new conversation, before its first turn), so the git part shows from the start.
let startFolder = ''

/**
 * The session's project root, or, when that is no repository, the one repository directly
 * beneath it (a session opened on a folder that holds the project: AI-Games/kingshot).
 */
async function gitDir($: Engine): Promise<string | undefined> {
  const root = (await $.session.root().catch(() => undefined)) || startFolder || undefined
  if (!root) return undefined
  if (gitFolder?.root === root) return gitFolder.dir
  let dir = root
  const top = await $.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd: root, timeoutMs: 15_000 }).catch(() => null)
  if (top && top.exitCode !== 0 && /not a git repository/i.test(top.stderr)) {
    const entries = await $.fs.list(root).catch(() => [])
    const repos: string[] = []
    for (const x of entries) {
      if (x.kind === 'dir' && !x.name.startsWith('.') && await $.fs.exists(`${root}/${x.name}/.git`)) repos.push(`${root}/${x.name}`)
    }
    if (repos.length === 1) dir = repos[0]!
    else if (repos.length > 1) {
      // Several (a repo, its worktree, a second clone): the one being worked on, with uncommitted
      // changes first, then the newest commit.
      const scored = await Promise.all(repos.map(async r => {
        const [st, at] = await Promise.all([
          $.process.run(['git', 'status', '--porcelain'], { cwd: r, timeoutMs: 15_000 }).catch(() => null),
          $.process.run(['git', 'log', '-1', '--format=%ct'], { cwd: r, timeoutMs: 15_000 }).catch(() => null),
        ])
        return { r, isDirty: !!st?.stdout.trim(), at: Number(at?.stdout.trim()) || 0 }
      }))
      scored.sort((a, b) => Number(b.isDirty) - Number(a.isDirty) || b.at - a.at)
      dir = scored[0]!.r
    }
  } else if (!top || top.exitCode !== 0) {
    return root // git itself failed (a timeout, a slow start): look again next time
  }
  gitFolder = { root, dir }
  return dir
}

async function runGit($: Engine, args: string[], timeoutMs = 15_000) {
  // Always in the project's folder: a hook run for a subagent otherwise runs in the
  // subagent's folder, and one outside the repo would take the git part off the strip.
  const cwd = await gitDir($)
  // GIT_TERMINAL_PROMPT=0: a remote that wants credentials fails fast instead of hanging.
  return $.process.run(['git', ...args], { cwd, timeoutMs, env: { GIT_TERMINAL_PROMPT: '0' } })
}

/** Downloads remote refs only (never touches your files), so "behind" / "diverged" stay true. */
async function fetchRemote($: Engine) {
  const g = await read($, git)
  if (!g.isRepo || !g.hasUpstream) return
  try {
    await runGit($, ['fetch', '--quiet', '--no-tags'], 30_000)
    await noticeRemotePush($, g.branch)
  } catch {}
}

/** After a fetch: new upstream commits you don't have yet → one popup naming who pushed them. */
async function noticeRemotePush($: Engine, branch: string) {
  const up = (await runGit($, ['rev-parse', '@{u}'])).stdout.trim()
  if (!up) return
  const seen = await read($, remoteSeen)
  await update($, remoteSeen, () => up)
  if (seen === null || seen === up) return // first look this session, or nothing new
  const isAlreadyHere = (await runGit($, ['merge-base', '--is-ancestor', up, 'HEAD'])).exitCode === 0
  if (isAlreadyHere) return // your own push (Ship, terminal, GitKraken)
  const log = await runGit($, ['log', '--format=%an', `${seen}..${up}`])
  const authors = log.stdout.split('\n').map(a => a.trim()).filter(Boolean)
  if (authors.length === 0) return
  const names = [...new Set(authors)].slice(0, 2).join(' and ')
  $.ui.toast(`${names} pushed ${authors.length} commit${authors.length === 1 ? '' : 's'} to ${branch} - pull before you continue`, { timeoutMs: 10_000 })
}

const GIT_OPERATIONS: [string, string][] = [
  ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'],
]

/** Which multi-step git operation is stopped halfway, if any (its marker in the git dir). */
async function gitOperation($: Engine): Promise<string | null> {
  const r = await runGit($, ['rev-parse', '--absolute-git-dir'])
  if (r.exitCode !== 0) return null
  const dir = r.stdout.trim()
  for (const [marker, name] of GIT_OPERATIONS) {
    if (await $.fs.exists(`${dir}/${marker}`)) return name
  }
  return null
}

async function refreshGit($: Engine): Promise<GitState> {
  const next: GitState = { isRepo: false, branch: '', changed: 0, ahead: 0, behind: 0, hasUpstream: false, conflicts: 0, operation: null }
  try {
    // The three git calls run side by side: each one costs a process start (slow on Windows).
    const [r, op, log, numstat] = await Promise.all([
      runGit($, ['status', '--porcelain=v2', '--branch']),
      gitOperation($).catch(() => null),
      runGit($, ['log', '-1', '--format=%ct', '--name-only']).catch(() => null), // the age is drawn from the time, kept current
      runGit($, ['diff', '--numstat', 'HEAD']).catch(() => null),
    ])
    // A failed status (a timeout, a lock held by another git, a slow start under load) keeps the
    // last reading: only git saying "not a git repository" takes the part off the strip.
    if (r.exitCode !== 0 && !/not a git repository/i.test(r.stderr)) return await read($, git)
    if (r.exitCode === 0) {
      next.isRepo = true
      const untracked: string[] = []
      for (const line of r.stdout.split('\n')) {
        if (line.startsWith('# branch.head ')) next.branch = line.slice(14).trim()
        else if (line.startsWith('# branch.upstream ')) next.hasUpstream = true
        else if (line.startsWith('# branch.ab ')) {
          const m = /\+(\d+) -(\d+)/.exec(line)
          if (m) { next.ahead = Number(m[1]); next.behind = Number(m[2]) }
        } else if (line.trim() && !line.startsWith('#')) {
          next.changed += 1
          if (line.startsWith('u ')) next.conflicts += 1
          if (line.startsWith('? ')) untracked.push(line.slice(2).trim())
        }
      }
      next.operation = op
      // Line counts per file against HEAD (numstat: "added<TAB>removed<TAB>path", "-" for binary).
      const stats: FileStat[] = []
      for (const line of numstat && numstat.exitCode === 0 ? numstat.stdout.split('\n') : []) {
        const [a, d, ...rest] = line.split('\t')
        const path = rest.join('\t').trim()
        if (!path) continue
        const isBinary = a === '-'
        stats.push({ path, added: isBinary ? 0 : Number(a) || 0, removed: isBinary ? 0 : Number(d) || 0, kind: isBinary ? 'binary' : 'edit' })
      }
      for (const path of untracked) stats.push({ path, added: 0, removed: 0, kind: 'new' })
      next.stats = stats.slice(0, 50)
      next.added = stats.reduce((n, s) => n + s.added, 0)
      next.removed = stats.reduce((n, s) => n + s.removed, 0)
      if (log && log.exitCode === 0) {
        const [secs, ...names] = log.stdout.split('\n').map(l => l.trim()).filter(Boolean)
        if (secs) {
          next.lastAt = Number(secs)
          next.lastFiles = names.slice(0, 3).map(baseName)
          next.lastFilesMore = Math.max(0, names.length - 3)
        }
      }
      if (next.ahead > 0) {
        const p = await runGit($, ['log', '@{u}..HEAD', '--format=%s', '-n', '5']).catch(() => null)
        if (p && p.exitCode === 0) next.toPush = p.stdout.split('\n').map(l => l.trim()).filter(Boolean)
      }
    }
  } catch {
    return await read($, git)
  }
  await update($, git, () => next)
  return next
}

/** A path's last part: "hooks/register.tsx" → "register.tsx" (a folder keeps its name). */
function baseName(path: string): string {
  return path.replace(/[\\/]$/, '').split(/[\\/]/).pop() ?? path
}

/** "register.tsx +12 −3", "logo.png new", "font.woff binary". */
function fileLine(s: FileStat): string {
  const name = baseName(s.path)
  return s.kind === 'new' ? `${name} new` : s.kind === 'binary' ? `${name} binary` : `${name} +${s.added} −${s.removed}`
}

async function commitMessage($: Engine): Promise<string> {
  const stat = await runGit($, ['status', '--short'])
  const diff = await runGit($, ['diff', 'HEAD', '--no-color'])
  const fallback = `Update ${stat.stdout.trim().split('\n').length} files`
  const r = await $.model.complete({
    model: SMART_MODEL,
    effort: 'low',
    maxTokens: 200,
    timeoutMs: 20_000,
    system: 'You write git commit messages. Reply with the message only: one imperative subject line under 72 chars, optionally a blank line and up to 3 short bullet lines.',
    prompt: `Files:\n${stat.stdout.slice(0, 3000)}\n\nDiff (truncated):\n${diff.stdout.slice(0, 8000)}`,
  })
  return r.isAnswered && r.text.trim() ? r.text.trim() : fallback
}

// ── questions in a row under the strip ──────────────────────────
// Never Claude Code's question dialog: that one adds "Other" / "Skip", and asked
// near the end of a turn its answer reaches the model.

let answerRowAsk: ((choice: string | null) => void) | null = null

/** Asks in a row under the strip; resolves to the chosen option, or null when dismissed. */
async function askInRow($: Engine, text: string, options: string[]): Promise<string | null> {
  answerRowAsk?.(null) // a newer question replaces an unanswered one
  const choice = new Promise<string | null>(resolve => { answerRowAsk = resolve })
  await update($, rowAsk, () => ({ text, options }))
  const result = await choice
  await update($, rowAsk, () => null)
  return result
}

/** A row button's answer; after a reload nobody waits for it, so the row just closes. */
async function answerRow($: Engine, choice: string | null) {
  const resolve = answerRowAsk
  answerRowAsk = null
  if (resolve) resolve(choice)
  else await update($, rowAsk, () => null)
}

async function ship($: Engine) {
  if (await read($, isShipping)) return
  const g = await refreshGit($)
  if (!g.isRepo) return $.ui.toast('Not a git repository')
  if (g.conflicts || g.operation) return $.ui.toast(`Finish the ${g.operation ?? 'merge'} first: ${g.conflicts} conflicted file${g.conflicts === 1 ? '' : 's'}`)
  if (g.changed === 0 && g.ahead === 0) return $.ui.toast(`Nothing to ship on ${g.branch}`)

  const options = g.changed > 0 ? ['Commit', 'Commit + push'] : ['Push']
  const question = g.changed > 0
    ? `Ship ${g.changed} changed file${g.changed === 1 ? '' : 's'} on ${g.branch}?`
    : `Push ${g.ahead} commit${g.ahead === 1 ? '' : 's'} on ${g.branch}?`
  const choice = await askInRow($, question, options)
  if (!choice || !options.includes(choice)) return

  await update($, isShipping, () => true)
  try {
    if (choice !== 'Push') {
      const buildError = await buildCheck($)
      if (buildError) return $.ui.toast(`Build failed, nothing committed: ${buildError}`, { timeoutMs: 10_000 })
      const message = await commitMessage($)
      // Everything except the mod's own auto-written handoff note.
      await runGit($, ['add', '-A', '--', '.', ':(exclude).claude/handoff.md'])
      const c = await runGit($, ['commit', '-m', message])
      if (c.exitCode !== 0) return $.ui.toast(`Commit failed: ${(c.stderr || c.stdout).trim().split('\n')[0]}`)
      $.ui.toast(`Committed: ${message.split('\n')[0]}`)
    }
    if (choice !== 'Commit') {
      const p = await runGit($, g.hasUpstream ? ['push'] : ['push', '-u', 'origin', g.branch], 120_000)
      if (p.exitCode === 0) {
        const up = (await runGit($, ['rev-parse', '@{u}'])).stdout.trim()
        if (up) await update($, remoteSeen, () => up)
      }
      $.ui.toast(p.exitCode === 0 ? `Pushed ${g.branch}` : `Push failed: ${p.stderr.trim().split('\n').pop()}`)
    }
  } finally {
    await update($, isShipping, () => false)
    await refreshGit($)
  }
}

const SHIP_BUILD = true // run the project's build before Ship commits
const ANDROID_JAVA_HOME = 'C:/Program Files/Android/Android Studio/jbr'

/** Runs the project's build; resolves the first error line, or null when it passed or there is none. */
async function buildCheck($: Engine): Promise<string | null> {
  if (!SHIP_BUILD) return null
  const cwd = (await $.session.root().catch(() => '')) || (await $.session.cwd())
  const wrap = (argv: string[]) => (isWindows(cwd) ? ['cmd', '/c', ...argv] : argv)
  let argv: string[] | null = null
  let env: Record<string, string> | undefined
  const pkg = await readJson($, `${cwd}/package.json`)
  if (pkg?.scripts?.build) argv = wrap(['npm', 'run', 'build'])
  else if (await $.fs.exists(`${cwd}/gradlew.bat`) || await $.fs.exists(`${cwd}/gradlew`)) {
    argv = isWindows(cwd) ? ['cmd', '/c', 'gradlew.bat', 'assembleDebug'] : ['./gradlew', 'assembleDebug']
    if (await $.fs.exists(ANDROID_JAVA_HOME)) env = { JAVA_HOME: ANDROID_JAVA_HOME }
  }
  if (!argv) return null
  $.ui.toast(`Building before commit: ${argv.slice(isWindows(cwd) ? 2 : 0).join(' ')}…`)
  try {
    const r = await $.process.run(argv, { timeoutMs: 600_000, env })
    if (r.exitCode === 0) return null
    const lines = `${r.stderr}\n${r.stdout}`.split('\n').map(l => l.trim()).filter(Boolean)
    return (lines.find(l => /error/i.test(l)) ?? lines[lines.length - 1] ?? `exit ${r.exitCode}`).slice(0, 140)
  } catch (err) {
    return `build did not finish (${String(err).slice(0, 80)})`
  }
}

// ── changes: the diff pane and pull requests ────────────────────

const DIFF_MAX_CHARS = 10_000 // what one Code element draws
const DEFAULT_BRANCHES = new Set(['main', 'master'])

/** Shows one changed file's diff against HEAD in the diff pane: its hunks only, cut at a hunk to fit. */
async function openDiff($: Engine, paths: string[], index: number) {
  const path = paths[index]
  if (!path) return
  const g = await read($, git)
  const isNew = g.stats?.find(s => s.path === path)?.kind === 'new'
  let text = ''
  let note: string | null = null
  try {
    // Status and numstat paths are the repository's, so the diff is asked by the full path.
    const top = (await runGit($, ['rev-parse', '--show-toplevel'])).stdout.trim()
    const r = await runGit($, isNew
      ? ['diff', '--no-color', '--no-index', '--', '/dev/null', `${top}/${path}`]
      : ['diff', '--no-color', 'HEAD', '--', `${top}/${path}`])
    const lines = r.stdout.split('\n')
    const first = lines.findIndex(l => l.startsWith('@@'))
    text = first === -1 ? '' : lines.slice(first).join('\n').replace(/\n+$/, '')
  } catch {}
  if (text.length > DIFF_MAX_CHARS) {
    // Cut between hunks: a hunk cut in the middle no longer draws as a diff.
    const cut = text.lastIndexOf('\n@@', DIFF_MAX_CHARS)
    text = text.slice(0, cut > 0 ? cut : text.lastIndexOf('\n', DIFF_MAX_CHARS))
    note = 'The rest of this diff is longer than the pane draws.'
  }
  if (!text) note = 'No text changes to show (a binary file, or a folder).'
  await update($, diffView, () => ({ paths, index, text, note }))
  await $.ui.open({ id: DIFF_PANE, title: baseName(path), closeOnEscape: true })
}

/** A pull request for this branch: Create or Draft asked in the strip row, the title and description from Sonnet. */
async function createPr($: Engine) {
  const g = await refreshGit($)
  if (!g.isRepo || DEFAULT_BRANCHES.has(g.branch)) return $.ui.toast(`A pull request starts from a branch other than ${g.branch || 'main'}`)
  const head = await runGit($, ['rev-parse', '--abbrev-ref', 'origin/HEAD']).catch(() => null)
  const base = head && head.exitCode === 0 && head.stdout.trim() ? head.stdout.trim().replace(/^origin\//, '') : 'main'
  const hasGh = await $.process.run(['gh', '--version'], { timeoutMs: 10_000 }).then(r => r.exitCode === 0, () => false)
  if (!hasGh) {
    // Without the GitHub CLI, Claude takes it from the prompt (filled, never sent).
    await $.prompt.fill({ text: `Create a pull request from ${g.branch} into ${base}, with a title and description from its commits.`, mode: 'replace' })
    return $.ui.toast('GitHub CLI (gh) not found: the request is in the prompt for Claude')
  }
  const open = await $.process.run(['gh', 'pr', 'view', '--json', 'url', '-q', '.url'], { timeoutMs: 20_000 }).catch(() => null)
  if (open && open.exitCode === 0 && open.stdout.trim()) return $.ui.toast(`A pull request is already open: ${open.stdout.trim()}`, { timeoutMs: 10_000 })

  const pushFirst = g.ahead > 0 || !g.hasUpstream
  const choice = await askInRow($, `Pull request ${g.branch} → ${base}${pushFirst ? ' (pushes the branch first)' : ''}?`, ['Create', 'Draft'])
  if (!choice) return
  await update($, isShipping, () => true)
  try {
    if (pushFirst) {
      const p = await runGit($, g.hasUpstream ? ['push'] : ['push', '-u', 'origin', g.branch], 120_000)
      if (p.exitCode !== 0) return $.ui.toast(`Push failed: ${p.stderr.trim().split('\n').pop()}`)
    }
    $.ui.toast('Writing the pull request…')
    const { title, body } = await prText($, base)
    const r = await $.process.run(
      ['gh', 'pr', 'create', '--base', base, '--title', title, '--body', body, ...(choice === 'Draft' ? ['--draft'] : [])],
      { timeoutMs: 60_000 },
    )
    const url = r.stdout.trim().split('\n').pop() ?? ''
    $.ui.toast(r.exitCode === 0
      ? `${choice === 'Draft' ? 'Draft pull request' : 'Pull request'} opened: ${url}`
      : `Pull request failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`, { timeoutMs: 10_000 })
  } finally {
    await update($, isShipping, () => false)
    await refreshGit($)
  }
}

/** The pull request's title and description, written by Sonnet from the branch's commits and files. */
async function prText($: Engine, base: string): Promise<{ title: string; body: string }> {
  const [log, stat] = await Promise.all([
    runGit($, ['log', `origin/${base}..HEAD`, '--format=- %s%n%b']),
    runGit($, ['diff', '--stat', `origin/${base}...HEAD`]),
  ])
  const subjects = log.stdout.split('\n').filter(l => l.startsWith('- '))
  const fallback = { title: (subjects[0] ?? '- Update').slice(2), body: subjects.join('\n') }
  const r = await $.model.complete({
    model: SMART_MODEL,
    effort: 'low',
    maxTokens: 800,
    timeoutMs: 30_000,
    system: 'You write GitHub pull request texts. Reply with the title on the first line (imperative, under 70 characters), a blank line, then the description in Markdown: a short summary paragraph and a "Changes" list. No sign-off, and no mention of AI or of who wrote it.',
    prompt: `Commits:\n${log.stdout.slice(0, 6000)}\n\nFiles changed:\n${stat.stdout.slice(0, 3000)}`,
  })
  if (!r.isAnswered || !r.text.trim()) return fallback
  const [title = '', ...rest] = r.text.trim().split('\n')
  return { title: title.replace(/^#+\s*/, '').trim() || fallback.title, body: rest.join('\n').trim() || fallback.body }
}

// ── loading the strip, and reloading it while developing ────────

/** For the credit line. Raised with plugin.json and marketplace.json at every release. */
const VERSION = '1.0.16'

/** Every reading the strip shows, in the background: limit + ctx first, then git, dev and the rest. */
function loadReadings($: Engine, cwd: string, at: number) {
  void refreshLimit($).then(() => seedCache($, cwd, at))
  void refreshGit($).then(() => fetchRemote($)).then(() => refreshGit($))
  // A dev server that isn't running takes Windows ~2-4 s to refuse, so its probe never holds the rest.
  void loadDev($, cwd)
}

/** Reads which dev server the project has (or the one picked with ⇄) and whether it answers. */
async function loadDev($: Engine, cwd: string) {
  const found = await detectDev($, cwd)
  await update($, dev, (): DevState => ({ port: found?.port ?? null, status: found ? 'down' : 'none', error: null }))
  await probeDev($)
}

/**
 * /strip reload: every panel and question closed, every reading taken again, as at a session's start.
 * (Edited code loads by itself with CLAUDE_CODE_PLUGIN_DIR_WATCH=1: each save reloads this plugin alone.)
 * Fresh also forgets the auto-update answer and this project's saved data, so first-run behavior shows again.
 */
async function reloadStrip($: Engine, cwd: string, isFresh: boolean) {
  await answerRow($, null)
  await Promise.all([
    update($, nextSteps, (s): NextState => ({ ...s, isOpen: false, view: 'main' })),
    update($, stripMenu, () => false),
    update($, isChangesOpen, () => false),
    update($, devPicker, () => null),
    update($, agents, a => ({ ...a, isOpen: false })),
    update($, diffView, () => null),
    update($, handoffStep, () => null),
    update($, demo, () => null),
    update($, isShipping, () => false),
    update($, isWritingHandoff, () => false),
    update($, remoteSeen, () => null),
  ])
  if (isFresh) {
    await Promise.all([
      $.store.delete(storeKey(cwd)),
      $.store.delete(briefCacheKey(cwd)),
      update($, cache, (c): CacheState => ({ ...c, lastTurnAt: null, resetReason: null })),
      update($, context, (c): ContextState => ({ ...c, percent: null, tokens: null })),
      update($, brief, () => null),
    ])
  }
  const at = await $.clock.now()
  await update($, now, () => at)
  loadReadings($, cwd, at)
  $.ui.toast(isFresh ? 'OneLiner reloaded fresh: saved answers and project data forgotten' : 'OneLiner reloaded')
}

// ── helper agents ───────────────────────────────────────────────

const AGENT_SIZES = [1, 3, 5, 10, 15, 20] // the chips; Custom steps 1 to AGENT_MAX
const AGENT_MAX = 20 // Claude Code runs at most 20 agents at once by default: no queue needed below it
// One color per helper, in turn: its dot in the panel and its seat in the row of seats.
const HELPER_COLORS = ['#EE9D5B', '#6a6ae4', '#4fb38a', '#F7D35C', '#e34a9e', '#5bb6ee', '#c48cf0', '#e36a5b']
const AGENTS_ARMED_COLOR = '#6a6ae4' // ◈ N before the task starts: set, not yet running

/** Set for the next task: a cap, or the model one below. */
const isArmed = (a: AgentsState) => a.cap !== null || a.model === 'fast'

/** Fast & cheap: the model one below the one you are on (Haiku has none below it). */
function stepDown(model: string): 'opus' | 'sonnet' | 'haiku' | null {
  if (/fable/i.test(model)) return 'opus'
  if (/opus/i.test(model)) return 'sonnet'
  if (/sonnet/i.test(model)) return 'haiku'
  return null
}

const modelName = (alias: string) => alias[0]!.toUpperCase() + alias.slice(1)

/** What Claude reads beside your prompt while a cap is set: split where the work really splits, never past the cap. */
function helperInstruction(cap: number): string {
  const many = cap === 1 ? 'one helper' : `${cap} helpers`
  return [
    `Helper agents for this task: up to ${many}, set by the user in OneLiner.`,
    'Where the work splits into independent pieces (one per file, item, section or question), launch one helper',
    '(the Agent tool) per piece, all in one message so they run in parallel,',
    `at most ${cap} in total for this task. Give each helper a short description of 3 to 5 words.`,
    'Never pad with work that is not needed: if the task does not split, do it yourself.',
    'When the helpers finish, combine their results into one answer.',
  ].join(' ')
}

/** m:ss since a helper started (or how long it took). */
function helperClock(helper: Helper, at: number): string {
  const secs = Math.max(0, Math.round(((helper.endedAt ?? at) - helper.startedAt) / 1000))
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
}

/** Back to Auto and the same model, the helpers' list kept for a look. */
async function disarmAgents($: Engine) {
  await update($, agents, (a): AgentsState => ({ ...a, cap: null, model: 'same', isCustom: false }))
}

// ── dev server ──────────────────────────────────────────────────

type LaunchConfig = { name?: string; runtimeExecutable?: string; runtimeArgs?: string[]; port?: number; env?: Record<string, string> }

async function readJson($: Engine, path: string): Promise<any> {
  try { return (await $.fs.exists(path)) ? JSON.parse(String(await $.fs.read(path))) : null } catch { return null }
}

/**
 * A dev server the project can run: a launch.json configuration, or a package.json "dev" script in
 * the project's folder or one folder down (web/, app/). `dir` is where it starts; `script` the npm
 * script's text, for passing it another port.
 */
type DevCandidate = { id: string; name: string; port: number; argv: string[]; env?: Record<string, string>; dir: string; script?: string }

/** The server picked with ⇄ for a project, and a port of your own for it (else its own). */
type DevPick = { id: string; port?: number }
const devPickKey = (cwd: string) => `devPick:${cwd.toLowerCase()}`

/** Tools whose dev command takes `--port N`: an npm script for one of them gets it after `--`. */
const PORT_FLAG_TOOLS = /\b(next|vite|astro|nuxi?|svelte-kit|remix|webpack(-dev-server)?|ng)\b/

/** The port a dev script names (`--port 3210`, `-p 3210`, `PORT=3210`), else null. */
function scriptPort(script: string): number | null {
  const m = /(?:--port[= ]|\s-p\s+|PORT=)(\d{2,5})\b/.exec(` ${script}`)
  return m ? Number(m[1]) : null
}

/** PORT= in the folder's .env.local or .env, else null. */
async function envPort($: Engine, dir: string): Promise<number | null> {
  for (const name of ['.env.local', '.env']) {
    try {
      if (!(await $.fs.exists(`${dir}/${name}`))) continue
      const m = /^\s*PORT\s*=\s*["']?(\d{2,5})/m.exec(String(await $.fs.read(`${dir}/${name}`)))
      if (m) return Number(m[1])
    } catch {}
  }
  return null
}

/** Every dev server the project can run: launch.json's first, then the "dev" scripts, the root's first. */
async function devCandidates($: Engine, cwd: string): Promise<DevCandidate[]> {
  const isWin = isWindows(cwd)
  const wrap = (argv: string[]) => (isWin ? ['cmd', '/c', ...argv] : argv)
  const out: DevCandidate[] = []
  const launch = await readJson($, `${cwd}/.claude/launch.json`)
  const configs: LaunchConfig[] = Array.isArray(launch?.configurations) ? launch.configurations : []
  configs.forEach((cfg, i) => {
    if (!cfg?.port) return
    const exe = cfg.runtimeExecutable ?? 'npm'
    const args = cfg.runtimeArgs ?? ['run', 'dev']
    // A path (.venv/Scripts/python.exe) runs as is, from the project: cmd reads its "/" as a switch.
    // A bare name (npm, npx, php) goes through cmd on Windows, which finds the .cmd shims; cmd itself runs as is.
    const isPath = /[\\/]/.test(exe)
    const full = /^([A-Za-z]:)?[\\/]/.test(exe) ? exe : `${cwd}/${exe}`
    const argv = isPath ? [isWin ? full.replace(/\//g, '\\') : full, ...args]
      : /^cmd(\.exe)?$/i.test(exe) ? [exe, ...args] : wrap([exe, ...args])
    // Streamlit asks for an email on its first run and opens a browser: headless skips both.
    const env = { ...(args.includes('streamlit') ? { STREAMLIT_SERVER_HEADLESS: 'true' } : {}), ...(cfg.env ?? {}) }
    out.push({ id: `launch:${cfg.name ?? i}`, name: cfg.name ?? `config ${i + 1}`, port: cfg.port, argv, env, dir: cwd })
  })
  const subs = (await $.fs.list(cwd).catch(() => []))
    .filter(x => x.kind === 'dir' && !x.name.startsWith('.') && x.name !== 'node_modules')
    .map(x => `${cwd}/${x.name}`)
  for (const dir of [cwd, ...subs]) {
    const script = (await readJson($, `${dir}/package.json`))?.scripts?.dev
    if (typeof script !== 'string') continue
    const rel = dir === cwd ? '' : dir.slice(cwd.length + 1)
    const port = scriptPort(script) ?? (await envPort($, dir))
      ?? (/astro/.test(script) ? 4321 : /vite|svelte-kit/.test(script) ? 5173 : /\bng\s+serve/.test(script) ? 4200 : 3000)
    out.push({ id: `script:${rel || '.'}`, name: rel || baseName(cwd), port, argv: wrap(['npm', 'run', 'dev']), dir, script })
  }
  return out
}

/**
 * The same server on another port: the old port written in its command is swapped for the new one,
 * PORT is set, and an npm script for a tool that takes it gets `-- --port N`.
 */
function withPort(c: DevCandidate, port: number): DevCandidate {
  if (port === c.port) return c
  const old = new RegExp(`(?<![\\d.])${c.port}(?!\\d)`, 'g')
  let argv = c.argv.map((a, i) => (i === 0 ? a : a.replace(old, String(port))))
  if (c.script !== undefined && PORT_FLAG_TOOLS.test(c.script)) argv = [...argv, '--', '--port', String(port)]
  return { ...c, port, argv, env: { ...(c.env ?? {}), PORT: String(port) } }
}

/** The project's dev server: the one picked with ⇄ (on its port), else the first one found. */
async function detectDev($: Engine, cwd: string): Promise<DevCandidate | null> {
  const all = await devCandidates($, cwd)
  const pick = (await $.store.get(devPickKey(cwd)).catch(() => undefined)) as DevPick | undefined
  const picked = pick ? all.find(c => c.id === pick.id) : undefined
  if (picked) return pick?.port ? withPort(picked, pick.port) : picked
  return all[0] ?? null
}

/**
 * ⇄'s choice: another server (`id`), another port for it, or back to the first one found (null).
 * A server Start launched stops first and starts again as picked.
 */
async function pickDev($: Engine, cwd: string, choice: DevPick | null) {
  const wasRunning = devProc !== null
  if (wasRunning) await stopDev($, cwd)
  if (choice) await $.store.set(devPickKey(cwd), choice)
  else await $.store.delete(devPickKey(cwd))
  await update($, devPicker, () => null)
  await loadDev($, cwd)
  if (wasRunning) await startDev($, cwd)
}

let isProbing = false // one probe at a time
let devProc: AsyncGenerator<unknown, unknown> | null = null // the server Start launched, while it runs

async function probeDev($: Engine) {
  const d = await read($, dev)
  if (d.port === null || isProbing) return
  isProbing = true
  try {
    const r = await $.http.fetch(`http://localhost:${d.port}/`)
    const error = r.status >= 500 ? firstErrorLine(r.text) : null
    const status = error ? 'error' : 'up'
    // Written only when it changed: every write redraws the strip, which would close an open hover.
    // An answer ends "starting" too: some servers never print a line the spawn watch knows.
    if (d.status !== status || d.error !== error) await update($, dev, (cur): DevState => ({ ...cur, status, error }))
  } catch {
    // Not answering yet while starting is normal: only the server's exit turns it down.
    if (d.status !== 'down' && d.status !== 'starting') await update($, dev, (cur): DevState => (cur.status === 'starting' ? cur : { ...cur, status: 'down' }))
  } finally {
    isProbing = false
  }
}

/**
 * Ends whatever listens on the port, with its child processes: the server Start launched, or one
 * started by Claude or in a terminal. `cmd /c npm run dev` alone would leave node running on Windows.
 */
async function killPort($: Engine, cwd: string, port: number) {
  try {
    if (isWindows(cwd)) {
      const { stdout } = await $.process.run(['netstat', '-ano'])
      const pids = new Set<string>()
      for (const line of stdout.split(/\r?\n/)) {
        // A listening socket's remote end is *:0; the state word ("LISTENING") is translated on some Windows.
        const [proto, local, remote, , pid] = line.trim().split(/\s+/)
        if (proto === 'TCP' && local?.endsWith(`:${port}`) && remote?.endsWith(':0') && pid && pid !== '0') pids.add(pid)
      }
      for (const pid of pids) await $.process.run(['taskkill', '/PID', pid, '/T', '/F']).catch(() => null)
    } else {
      const { stdout } = await $.process.run(['lsof', '-ti', `tcp:${port}`, '-sTCP:LISTEN'])
      for (const pid of stdout.split(/\s+/).filter(x => /^\d+$/.test(x))) await $.process.run(['kill', pid]).catch(() => null)
    }
  } catch {}
}

/** ■ on the dev part's hover: the server stops, the strip says so at once. */
async function stopDev($: Engine, cwd: string) {
  const d = await read($, dev)
  if (d.port === null) return
  const proc = devProc
  devProc = null
  void proc?.return(undefined).catch(() => {})
  await killPort($, cwd, d.port)
  await update($, dev, (cur): DevState => ({ ...cur, status: 'down', error: null }))
}

/** ↻ on the dev part's hover: stop, then start again. */
async function restartDev($: Engine, cwd: string) {
  await stopDev($, cwd)
  await startDev($, cwd)
}

function firstErrorLine(text: string): string {
  const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  const m = /([A-Za-z]*Error[^.]{0,100})/.exec(plain)
  return (m?.[1] ?? plain).trim().slice(0, 100) || 'server error'
}

async function startDev($: Engine, cwd: string) {
  const found = await detectDev($, cwd)
  if (!found) return
  await update($, dev, (cur): DevState => ({ ...cur, status: 'starting', error: null }))
  // In the project root, where launch.json's commands are written from: the session's own folder
  // moves when Claude changes directory, and "cd web-polish" would then fail at once.
  // A script one folder down starts in its own folder.
  const proc = $.process.spawn({ argv: found.argv, cwd: found.dir, ...(found.env ? { env: found.env } : {}) })
  devProc = proc
  let lastLine = ''
  let wasUp = false
  void (async () => {
    try {
      for await (const piece of proc) {
        if ('text' in piece) lastLine = piece.text.trim().split(/\r?\n/).filter(Boolean).pop() ?? lastLine
        if ('code' in piece && piece.code !== 0 && !wasUp && devProc === proc) {
          $.ui.toast(`Dev server exited (code ${piece.code})${lastLine ? `: ${lastLine.slice(0, 120)}` : ''}`, { timeoutMs: 10_000 })
        }
        // The address the server prints is the truth: Vite and Next move on when the port is taken (5174, 3001).
        const said = !wasUp && 'text' in piece ? /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/.exec(piece.text) : null
        if (said && Number(said[1]) !== found.port) {
          const port = Number(said[1])
          await update($, dev, (cur): DevState => ({ ...cur, port }))
        }
        if ('text' in piece && /(localhost|127\.0\.0\.1|0\.0\.0\.0):\d+|ready in|started server|can now view/i.test(piece.text)) wasUp = true
        if ('text' in piece && /error/i.test(piece.text)) {
          await update($, dev, (cur): DevState => ({ ...cur, error: (piece.text.trim().split('\n')[0] ?? '').slice(0, 100) }))
        }
        if ('text' in piece && /(localhost|127\.0\.0\.1|0\.0\.0\.0):\d+|ready in|started server|can now view/i.test(piece.text)) {
          await update($, dev, (cur): DevState => ({ ...cur, status: 'up' }))
        }
      }
    } catch {}
    if (devProc !== proc && devProc !== null) return // ↻ started a new one
    devProc = null
    await update($, dev, (cur): DevState => ({ ...cur, status: 'down' }))
  })()
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const REBUILD_CHECK_MS = 2500

/** After a turn that edited files: tells whether the running dev server rebuilt cleanly. */
async function reportRebuild($: Engine) {
  const before = await read($, dev)
  if (before.port === null || (before.status !== 'up' && before.status !== 'error')) return
  await probeDev($)
  const d = await read($, dev)
  if (d.status === 'up') $.ui.toast(`Dev server rebuilt · localhost:${d.port} - reload if the page didn't update`)
  else if (d.status === 'error') $.ui.toast(`Build error after the edit: ${d.error ?? 'see the dev server'}`, { timeoutMs: 10_000 })
}

// ── limits + cache ──────────────────────────────────────────────

/** The window reading from before the last compaction: usage() repeats it until a new response measures the window. */
let preCompactTokens: number | null = null

async function refreshLimit($: Engine) {
  try {
    const usage = await $.session.usage()
    const ctx = usage.context
    // Context first, on its own: the saved-cost lookup must never hold it back (or drop it when it fails).
    const percent = ctx.percent ?? (ctx.tokens != null && ctx.window ? (ctx.tokens / ctx.window) * 100 : null)
    // Right after a compaction no response has measured the window yet: keep the compaction's own count until one does.
    const isStale = (percent === null && ctx.tokens == null) || (preCompactTokens !== null && ctx.tokens === preCompactTokens)
    if (!isStale) preCompactTokens = null
    await update($, context, c => isStale
      ? { ...c, window: ctx.window ?? c.window, usd: c.usd ?? usage.cost?.usd ?? null }
      : { percent, tokens: ctx.tokens ?? null, window: ctx.window, usd: c.usd ?? usage.cost?.usd ?? null })
    if (usage.cost) {
      const cost = usage.cost
      void conversationCost($, usage.startedAt, cost.usd)
        .then(usd => update($, context, c => (c.usd === usd ? c : { ...c, usd })))
        .catch(() => {})
    }
    const five = usage.rateLimits.find(r => r.kind === 'five_hour') ?? usage.rateLimits[0]
    if (!five) {
      // No limits until this session's first request (an old session just opened, or right after a reload):
      // the last reading saved by any session, while its window lasts. Past its reset the strip shows 0%.
      const [last, cur, at] = await Promise.all([$.store.get(LAST_LIMIT_KEY) as Promise<LastLimit | undefined>, read($, limit), $.clock.now()])
      const isCurrent = last && (last.resetsAt ? true : at - last.at < 5 * 3_600_000)
      if (last && isCurrent && cur.percent === null) {
        await update($, limit, l => ({
          ...l, percent: last.percent, resetsAt: last.resetsAt, weekPercent: last.weekPercent, weekResetsAt: last.weekResetsAt, samples: [],
        }))
      }
      return
    }
    const isOverage = usage.rateLimits.some(r => (r.kind === 'five_hour' || r.kind === 'seven_day') && r.percentUsed >= 100)
    const week = usage.rateLimits.find(r => r.kind === 'seven_day')
    const at = await $.clock.now()
    const cur = await update($, limit, l => {
      const isSameWindow = l.resetsAt === (five.resetsAt ?? null)
      const samples = [...(isSameWindow ? l.samples ?? [] : []), { at, pct: five.percentUsed }]
        .filter(s => at - s.at <= FORECAST_WINDOW_MS)
        .slice(-90)
      return {
        ...l, percent: five.percentUsed, resetsAt: five.resetsAt ?? null, isOverage, samples,
        weekPercent: week?.percentUsed ?? null, weekResetsAt: week?.resetsAt ?? null,
      }
    })
    await recordHistory($, five.resetsAt ?? null, five.percentUsed, at)
    const last: LastLimit = { percent: five.percentUsed, resetsAt: five.resetsAt ?? null, weekPercent: week?.percentUsed ?? null, weekResetsAt: week?.resetsAt ?? null, at }
    void $.store.set(LAST_LIMIT_KEY, last)
    const fullAt = limitFullAt(cur)
    if (fullAt !== null && fullAt - at < FORECAST_WARN_MS && cur.forecastWarnedFor !== (cur.resetsAt ?? 'now')) {
      await update($, limit, l => ({ ...l, forecastWarnedFor: l.resetsAt ?? 'now' }))
      $.ui.toast(`At this pace the 5h limit fills ~${hhmmAt(fullAt)}${cur.resetsAt ? ` (resets ${hhmm(cur.resetsAt)})` : ''} - ship or write a handoff`, { timeoutMs: 10_000 })
    }
    if (five.percentUsed >= LIMIT_WARN_PCT && cur.warnedFor !== (five.resetsAt ?? 'now')) {
      await update($, limit, l => ({ ...l, warnedFor: five.resetsAt ?? 'now' }))
      $.ui.toast(`5h limit at ${Math.round(five.percentUsed)}%${five.resetsAt ? ` · resets ${hhmm(five.resetsAt)}` : ''} - ship or write a handoff now`, { timeoutMs: 10_000 })
    }
  } catch {}
}

const FORECAST_WINDOW_MS = 30 * 60_000 // pace = the last 30 min of readings
const FORECAST_MIN_SPAN_MS = 5 * 60_000 // need at least 5 min of readings
const FORECAST_WARN_MS = 30 * 60_000 // popup when full in under 30 min
const WEEK_SHOW_PCT = 70

/** When the 5h window fills at the recent pace (epoch ms), or null if it won't before it resets. */
function limitFullAt(l: LimitState): number | null {
  const s = l.samples ?? []
  if (s.length < 2 || l.percent === null || !l.resetsAt) return null
  const first = s[0]
  const last = s[s.length - 1]
  if (!first || !last) return null
  const span = last.at - first.at
  const rise = last.pct - first.pct
  if (span < FORECAST_MIN_SPAN_MS || rise <= 0) return null
  const fullAt = last.at + ((100 - last.pct) / rise) * span
  return fullAt < Date.parse(l.resetsAt) ? fullAt : null
}

// ── a prompt a limit stopped: offer to send it again ────────────

const LIMIT_ERROR = /hit your (?:session|weekly|monthly spend) limit|out of usage credits|requires usage credits|usage limit reached/i

/** Next model down when the current one needs credits: fable → opus → sonnet. */
function fallbackModel(current: string): string | null {
  if (/fable/i.test(current)) return 'opus'
  if (/opus/i.test(current)) return 'sonnet'
  return null
}

/** "resets 4pm" / "resets 6:20am" → the next such time, epoch ms. */
function parseResetTime(text: string, at: number): number | null {
  const m = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text)
  if (!m) return null
  let hour = Number(m[1]) % 12
  if (m[3]?.toLowerCase() === 'pm') hour += 12
  const d = new Date(at)
  d.setHours(hour, Number(m[2] ?? 0), 0, 0)
  if (d.getTime() <= at) d.setDate(d.getDate() + 1)
  return d.getTime()
}

async function offerResend($: Engine, errorText: string, prompt: string) {
  const at = await $.clock.now()
  const l = await read($, limit)
  // A session/weekly limit is account-wide: another model doesn't help, waiting does.
  const isAccountWide = /session limit|weekly limit/i.test(errorText)
  const resetAt = parseResetTime(errorText, at) ?? (l.resetsAt ? Date.parse(l.resetsAt) : null)
  let current = ''
  try { current = await $.session.model() } catch {}
  const target = isAccountWide ? null : fallbackModel(current)
  const options: string[] = []
  if (target) options.push(`Switch to ${target} & resend`)
  if (resetAt && isAccountWide) options.push(`Resend at ${hhmmAt(resetAt + 60_000)}`)
  if (options.length === 0) return
  const choice = await askInRow($, `That prompt didn't run (${(errorText.split(/[.·]/)[0] ?? errorText).trim()}). Send it again?`, options)
  if (!choice) return
  if (target && choice === `Switch to ${target} & resend`) {
    try {
      await $.command.run({ command: 'model', args: target })
      await $.prompt.submit({ text: prompt })
    } catch {
      $.ui.toast(`Couldn't switch to ${target}. Your prompt is back in the box.`, { timeoutMs: 8000 })
      void $.prompt.fill({ text: prompt, mode: 'replace' })
    }
  } else if (resetAt && choice.startsWith('Resend at')) {
    $.clock.after(Math.max(0, resetAt + 60_000 - at), () => void $.prompt.submit({ text: prompt }))
    $.ui.toast(`Will resend at ${hhmmAt(resetAt + 60_000)}. Keep this session open until then.`, { timeoutMs: 8000 })
  }
}

// ── limit history (for /limits) ─────────────────────────────────

const HISTORY_KEY = 'limit:history' // one per account: every session adds to the same window
// The last 5h / 7d reading, one per account: a session shows it before its own first request reports one.
const LAST_LIMIT_KEY = 'limit:last'
// A conversation's cost so far, across restarts: Claude Code's own ledger (what /cost shows) starts from 0
// each time the session's process starts, a resume included. Keyed by the conversation's first launch.
type CostCarry = { carried: number; lastSeen: number }
const costKey = (startedAt: number) => `cost:${startedAt}`
let costCarry: { key: string; carry: CostCarry } | null = null

/** The conversation's cost: what earlier runs of it cost, plus this run's ledger. */
async function conversationCost($: Engine, startedAt: number, usd: number): Promise<number> {
  const key = costKey(startedAt)
  if (costCarry?.key !== key) {
    const saved = (await $.store.get(key)) as CostCarry | undefined
    costCarry = { key, carry: saved ?? { carried: 0, lastSeen: 0 } }
  }
  const c = costCarry.carry
  // The ledger went down: a new run of the same conversation. What the last run reached is kept.
  const next: CostCarry = usd + 0.000_001 < c.lastSeen ? { carried: c.carried + c.lastSeen, lastSeen: usd } : { carried: c.carried, lastSeen: usd }
  if (next.carried !== c.carried || Math.abs(next.lastSeen - c.lastSeen) >= 0.005) {
    costCarry = { key, carry: next }
    void $.store.set(key, next)
  }
  return next.carried + usd
}
type LastLimit = { percent: number; resetsAt: string | null; weekPercent: number | null; weekResetsAt: string | null; at: number }
const WINDOW_MS = 5 * 60 * 60_000
type History = { resetsAt: string | null; points: { at: number; pct: number }[] }

async function recordHistory($: Engine, resetsAt: string | null, pct: number, at: number) {
  try {
    const saved = ((await $.store.get(HISTORY_KEY)) as History | undefined) ?? { resetsAt, points: [] }
    const points = saved.resetsAt === resetsAt ? saved.points : []
    const last = points[points.length - 1]
    if (last && last.pct === pct && at - last.at < 5 * 60_000) return // unchanged: one point per 5 min is plenty
    await $.store.set(HISTORY_KEY, { resetsAt, points: [...points, { at, pct }].slice(-400) })
  } catch {}
}

const BLOCKS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

/** One string per chart row (top first): each column filled up to its value, in eighths. */
function barRows(values: (number | null)[], rows: number): string[] {
  const out: string[] = []
  for (let r = rows - 1; r >= 0; r--) {
    out.push(values.map(v => {
      if (v === null) return ' '
      const eighths = Math.round((Math.min(100, Math.max(0, v)) / 100) * rows * 8) - r * 8
      return BLOCKS[Math.max(0, Math.min(8, eighths))]
    }).join(''))
  }
  return out
}

/** How long ago, the short way: 5s, 7m, 2h, 3d, 4mo, 1y. */
const shortAge = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h`
    : s < 30 * 86_400 ? `${Math.floor(s / 86_400)}d` : s < 365 * 86_400 ? `${Math.floor(s / (30 * 86_400))}mo` : `${Math.floor(s / (365 * 86_400))}y`
}
/** Token counts as people say them: 482k, 1M, 1.2M. */
const tokensShort = (n: number) => n >= 999_500_000 ? `${+(n / 1_000_000_000).toFixed(2)}B`
  : n >= 999_500 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`
const hhmmAt = (ms: number) => hhmm(new Date(ms).toISOString())

const hhmm = (iso: string) => {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Overage forces 5m; otherwise trust what the engine reported; else the 1h subscription default. */
function cacheTtl(c: CacheState, l: LimitState): number {
  return l.isOverage ? CACHE_TTL_OVERAGE_MIN : c.reportedTtl ?? CACHE_TTL_MIN
}

function cacheMinutesLeft(c: CacheState, ttl: number, at: number): number | null {
  if (c.lastTurnAt === null) return null
  return Math.max(0, Math.ceil(ttl - (at - c.lastTurnAt) / 60_000))
}

/** Seconds left, rounded up to the fast tick, for the last 2 minutes of a short cache. */
function cacheSecondsLeft(c: CacheState, ttl: number, at: number): number | null {
  if (c.lastTurnAt === null) return null
  const secs = Math.max(0, ttl * 60 - (at - c.lastTurnAt) / 1000)
  return Math.ceil(secs / 15) * 15
}

/** The short form of a strip label: "main · 4Δ · 2↑" → "main 4Δ 2↑", "5h 78% · full ~03:03" → "5h 78% →03:03". */
function compactSeg<T extends { text: string }>(s: T): T {
  if (s.text.startsWith('cache reset')) return { ...s, text: 'cache reset' }
  const text = s.text
    .replace(/ · /g, ' ')
    .replace(/ full ~/, ' →')
    .replace(/^cache /, '⏱')
    .replace(/^(ctx \d+%) \d+k$/, (_m, head: string) => head)
  return { ...s, text }
}

function secsLeftExact(c: CacheState, ttl: number, at: number): number | null {
  return c.lastTurnAt === null ? null : Math.max(0, ttl * 60 - (at - c.lastTurnAt) / 1000)
}

// ── keep warm ───────────────────────────────────────────────────

let isTurnRunning = false // a main turn's model request is running: it refreshes the cache itself
let turnRunningSince = 0 // when that request started; a turn whose end never came through stops counting after a while
let isPingTurn = false // the running (or queued) main turn is a keep-warm ping, not your work
let pingSentAt = 0 // when the last ping was sent: one whose turn never came back is forgotten after a while
const STALE_TURN_MS = 15 * 60_000

/** The 🔥 button: keep warm on or off. Every turn-on starts the ping count again. */
async function toggleKeepWarm($: Engine) {
  const c = await update($, cache, x => ({ ...x, keepWarm: !x.keepWarm, warmPings: 0 }))
  $.ui.toast(c.keepWarm
    ? `Keeping the cache warm: a short ping ${KEEP_WARM_LEAD_MIN} min before it runs out, up to ${KEEP_WARM_MAX} times`
    : 'Keep warm off', { timeoutMs: 6000 })
  // Already within the last 5 minutes: the ping goes now, not at the next minute's check.
  if (c.keepWarm) await keepWarmTick($)
}

/** Every minute: 5 minutes left of a 60-minute cache, no turn running, nothing typed → one short ping. */
async function keepWarmTick($: Engine) {
  const [c, l, at] = await Promise.all([read($, cache), read($, limit), $.clock.now()])
  if (!c.keepWarm) return
  if (isTurnRunning && at - turnRunningSince > STALE_TURN_MS) isTurnRunning = false
  if (isPingTurn && at - pingSentAt > STALE_TURN_MS) isPingTurn = false
  if (isTurnRunning || isPingTurn) return
  const ttl = cacheTtl(c, l)
  const secs = secsLeftExact(c, ttl, at)
  if (ttl < CACHE_TTL_MIN || secs === null || secs <= 0 || c.resetReason) {
    // A 5-minute cache, or one already gone: a ping can't pay for itself, so keep warm ends.
    await update($, cache, x => ({ ...x, keepWarm: false }))
    return void $.ui.toast(ttl < CACHE_TTL_MIN ? 'Keep warm off: the cache is 5 minutes now' : 'Keep warm off: the cache went cold')
  }
  if (secs > KEEP_WARM_LEAD_MIN * 60) return
  if ((await $.prompt.read()).text.trim()) return // you're typing: your own message will refresh it
  const pings = (c.warmPings ?? 0) + 1
  isPingTurn = true
  pingSentAt = at
  await update($, cache, x => ({ ...x, warmPings: pings, keepWarm: pings < KEEP_WARM_MAX }))
  try {
    await $.prompt.submit({ text: KEEP_WARM_TEXT })
  } catch {
    isPingTurn = false
    return
  }
  if (pings >= KEEP_WARM_MAX) $.ui.toast(`Keep warm off after ${KEEP_WARM_MAX} pings`, { timeoutMs: 8000 })
}

/** A setting change emptied the conversation cache: the next message re-sends everything. */
async function markCacheReset($: Engine, reason: string) {
  const c = await read($, cache)
  if (c.lastTurnAt === null) return // nothing cached yet
  await update($, cache, x => ({ ...x, resetReason: reason }))
  let tokens = 0
  try { tokens = (await $.session.usage()).context.tokens ?? 0 } catch {}
  $.ui.toast(`${reason.charAt(0).toUpperCase() + reason.slice(1)} changed: the next message re-sends ${tokens ? `~${tokensShort(tokens)} tokens` : 'the whole conversation'} without cache`, { timeoutMs: 8000 })
}

const ttlMinutes = (ttl: '5m' | '1h') => (ttl === '5m' ? 5 : 60)

async function seedCache($: Engine, cwd: string, at: number) {
  const c0 = await read($, cache)
  if (c0.lastTurnAt !== null) return // kept across a hot reload, or set by classic.SessionStart
  const stored = (await $.store.get(storeKey(cwd))) as Stored | undefined
  if (stored?.cacheAt) return void (await update($, cache, () => ({ ...c0, lastTurnAt: stored.cacheAt! })))
  try {
    // Nothing saved yet but a conversation is live: a mod loads as a turn ends, so the cache was just written.
    if (((await $.session.usage()).context.tokens ?? 0) > 0) await update($, cache, c => ({ ...c, lastTurnAt: at }))
  } catch {}
}

/** Share of the cache lifetime left, 0–1; 0 when cold or unknown. */
function cacheShare(c: CacheState, l: LimitState, at: number): number {
  const ttl = cacheTtl(c, l)
  return ((secsLeftExact(c, ttl, at) ?? 0) / 60) / ttl
}

// ── /strip demo: sample values for screenshots ──────────────────

const DEMO_LEVELS = ['green', 'yellow', 'red', 'next', 'ideas'] as const
// /strip demo play: the story a short GIF tells, looped. [level, how long it stays, ms]
const DEMO_PLAY: [(typeof DEMO_LEVELS)[number], number][] = [
  ['green', 2500], ['yellow', 2500], ['red', 2500], ['next', 2500], ['ideas', 3500],
]
type DemoLevel = (typeof DEMO_LEVELS)[number]

/** Sample state for one demo level, drawn by the real strip code. Times are relative to now. */
function demoFixture(level: DemoLevel, at: number, n: NextState): {
  g: GitState; d: DevState; l: LimitState; c: CacheState; ctx: ContextState; n: NextState
} {
  const min = 60_000
  const iso = (ms: number) => new Date(ms).toISOString()
  const base = level === 'next' || level === 'ideas' ? 'green' : level
  const g: GitState = {
    green: { isRepo: true, branch: 'main', changed: 0, ahead: 0, behind: 0, hasUpstream: true, conflicts: 0, operation: null },
    yellow: { isRepo: true, branch: 'main', changed: 4, ahead: 2, behind: 0, hasUpstream: true, conflicts: 0, operation: null },
    red: { isRepo: true, branch: 'main', changed: 5, ahead: 1, behind: 2, hasUpstream: true, conflicts: 3, operation: 'merge' },
  }[base]
  const d: DevState = {
    green: { port: 4321, status: 'up', error: null },
    yellow: { port: 4321, status: 'up', error: null },
    red: { port: 4321, status: 'error', error: 'Expected "}" but found end of file' },
  }[base] as DevState
  const limitBase = { warnedFor: null, isOverage: false, forecastWarnedFor: null, weekResetsAt: iso(at + 3 * 24 * 60 * min) }
  const l: LimitState = {
    green: { ...limitBase, percent: 34, resetsAt: iso(at + 190 * min), samples: [{ at: at - 30 * min, pct: 31 }, { at, pct: 34 }], weekPercent: 22 },
    // rising 12% in 20 min from 78% → fills before the reset in 2h
    yellow: { ...limitBase, percent: 78, resetsAt: iso(at + 125 * min), samples: [{ at: at - 20 * min, pct: 66 }, { at, pct: 78 }], weekPercent: 74 },
    red: { ...limitBase, percent: 93, resetsAt: iso(at + 23 * min), samples: [{ at: at - 20 * min, pct: 92 }, { at, pct: 93 }], weekPercent: 88 },
  }[base]
  const c: CacheState = {
    green: { lastTurnAt: at - 6 * min, readPercent: 98, reportedTtl: 60, resetReason: null },
    yellow: { lastTurnAt: at - 38 * min, readPercent: 41, reportedTtl: 60, resetReason: null },
    red: { lastTurnAt: at - 52 * min, readPercent: 12, reportedTtl: 60, resetReason: null },
  }[base]
  const ctx: ContextState = {
    green: { percent: 28, tokens: 56_000, window: 200_000 },
    yellow: { percent: 62, tokens: 124_000, window: 200_000 },
    red: { percent: 84, tokens: 168_000, window: 200_000 },
  }[base]
  const sampleNext: NextState = {
    ...n,
    isOpen: level === 'next' || level === 'ideas',
    view: level === 'ideas' ? 'suggest' : 'main',
    fromAnswer: [
      '**Add dark mode?** I recommend it: the design tokens are already in place.',
      'Let me add and rename habits',
      'Commit the habit tracker',
    ],
    optionGrades: [3, 0, 0],
    ai: ['Show weekly streaks on the home screen', 'Polish the empty state', 'Commit and push the habit tracker'],
    aiGrades: [3, 2, 1],
    aiStatus: 'done', // never 'idle' in demo: the ✦ row must not call a model
    aiVia: 'cache',
    model: 'claude-opus-5-5',
  }
  return { g, d, l, c, ctx, n: sampleNext }
}

// ── /strip: which parts show ────────────────────────────────────

/** Strip parts in strip order: id, label in the panel, words /strip <word> accepts. */
const STRIP_PARTS: { id: string; label: string; words: string[] }[] = [
  { id: 'git', label: 'git', words: ['git', 'ship', 'shipit'] },
  { id: 'dev', label: 'dev server', words: ['dev', 'server', 'devserver'] },
  { id: 'limit', label: '5h limit', words: ['limit', '5h', 'limits'] },
  { id: 'context', label: 'context', words: ['context', 'ctx'] },
  { id: 'cache', label: 'cache', words: ['cache', 'clock'] },
  { id: 'upgrade', label: 'upgrade', words: ['upgrade', 'better'] },
  { id: 'agents', label: 'agents', words: ['agents', 'helpers'] },
  { id: 'next', label: 'tools', words: ['tools', 'next', 'ideas', 'suggestions'] },
]
const HIDDEN_KEY = 'strip:hidden' // one $.store value: the same for every project and session

async function setHidden($: Engine, list: string[]) {
  await update($, hidden, () => list)
  await $.store.set(HIDDEN_KEY, list)
}

async function toggleHidden($: Engine, id: string): Promise<boolean> {
  const cur = await read($, hidden)
  const isNowHidden = !cur.includes(id)
  await setHidden($, isNowHidden ? [...cur, id] : cur.filter(x => x !== id))
  return isNowHidden
}

// ── next steps ──────────────────────────────────────────────────

const NEXT_MAX = 4
// Grades: 3 gold (best next move), 2 silver (useful), 1 bronze (low value), 0 ungraded.
const GRADE_COLORS: Record<number, string> = { 3: '#F7D35C', 2: '#C4D3E6', 1: '#EE9D5B' }
// 'text': whole label colored (the small › is what you click). 'dot': clickable label + a colored ●.
const GRADE_STYLE = 'text' as 'text' | 'dot'
// Screen 2 title gradient, left → right.
const IDEAS_FROM = '#6a6ae4'
// The desktop app's strip frame, so a hover detail covers what is under it.
const STRIP_FRAME_BG = '#212121'
const CREDIT_COLOR = '#4a4a4a' // "v1.0.1 © deadraw" in the next list: darker than dim text, there if you look
const IDEAS_TO ='#e34a9e'

/** The color `t` (0–1) of the way from one #rrggbb to another. */
function mixHex(from: string, to: string, t: number): string {
  const a = from.match(/[0-9a-f]{2}/gi)!.map(hex => parseInt(hex, 16))
  const b = to.match(/[0-9a-f]{2}/gi)!.map(hex => parseInt(hex, 16))
  return '#' + a.map((v, i) => Math.round(v + ((b[i] ?? v) - v) * t).toString(16).padStart(2, '0')).join('')
}
const SUGGEST_PROMPT = [
  'Suggest 3 things the user could ask you to do next, written the way the user would say them.',
  'Each one: short (under 60 characters), plain everyday words, about the result they would see, not the code.',
  'Never use function names, file paths, variable names, commands or jargon.',
  'Make the 3 different kinds: one that builds on or extends what was just made, one that improves how it looks or feels, one that wraps up (try it out, commit it, or note the progress).',
  'Examples of the right style: "Let me add and rename habits", "Polish the design", "Commit the habit tracker".',
].join(' ')

const GRADE_RULES = [
  'Grade each on its own merit, judged by how much it moves the user\'s current goal forward right now:',
  '3 = clearly the best next move, 2 = useful, 1 = fine but low value.',
  'Grades are absolute: several can share a grade, and none has to be 3.',
].join(' ')

/** Free guess for Claude's own options: the one it explicitly recommends is gold. */
const recommendedGrade = (option: string) =>
  /\brecommend|\(recommended\)|I'd (?:suggest|go with|pick)/i.test(option) ? 3 : 0

/** Tier 2: the options Claude offered at the end of its own answer. Costs nothing. */
/** Markdown off, whitespace collapsed: the text a pick puts in the prompt. */
const cleanMd = (t: string) => t.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()

/** Drops ★ Insight blocks (explanations, not choices): from the ★ line to the next ─── rule. */
function dropInsights(lines: string[]): string[] {
  const out: string[] = []
  let isInside = false
  for (const line of lines) {
    if (!isInside && line.includes('★ Insight')) { isInside = true; continue }
    if (isInside) { if (/─{10,}/.test(line)) isInside = false; continue }
    out.push(line)
  }
  return out
}

/** A short label for a long option: its bold title, else its first clause; ≤ 60 chars, cut at a word. */
function shortLabel(raw: string, max = 60): string {
  // Cut at the first clause break; a question keeps its "?".
  const firstClause = (text: string) =>
    text.split(/(?<=\?)\s|:\s|\s[—–-]\s|\.\s|,\s|\s(?:so|because|which)\s|\s\(/)[0]
  const bold = /^\s*\*\*(.+?)\*\*\s*(.*)$/.exec(raw)
  let t: string
  if (bold) {
    const head = cleanMd(bold[1] ?? '').replace(/[:.]$/, '')
    // A terse title ("Tier 3") gets the start of its sentence: "Tier 3: auto-pick by cache state".
    t = head.length < 20 && !head.endsWith('?') && bold[2] ? `${head}: ${firstClause(cleanMd(bold[2]))}` : head
  } else {
    t = firstClause(cleanMd(raw)) ?? raw
  }
  t = cleanMd(t).replace(/[:.,]$/, '')
  if (t.length <= max) return t
  const words = t.slice(0, max - 1)
  return `${words.slice(0, words.lastIndexOf(' ') > 20 ? words.lastIndexOf(' ') : words.length)}…`
}

function extractNextSteps(answer: string): string[] {
  const clean = (t: string) => t.trim()
  const lines = dropInsights(answer.trim().split('\n')).slice(-40)
  const item = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/
  const lead = /\b(next|options?|want me|should I|choose|pick|decide|decisions?|you can|I can|before I|which)\b/i

  // 1. The last list in the answer, if it sits near the end and the lines above it introduce choices.
  let end = -1
  for (let i = lines.length - 1; i >= 0; i--) if (item.test(lines[i] ?? '')) { end = i; break }
  if (end >= 0 && end >= lines.length - 6) {
    let start = end
    while (start > 0 && (item.test(lines[start - 1] ?? '') || /^\s{2,}\S/.test(lines[start - 1] ?? ''))) start--
    if (lead.test(lines.slice(Math.max(0, start - 3), start).join(' '))) {
      const items = lines.slice(start, end + 1)
        .map(l => item.exec(l)?.[1]).filter((x): x is string => !!x).map(clean)
      if (items.length) return items.slice(0, NEXT_MAX).map(x => x.slice(0, 300))
    }
  }

  // 2. Offers in the closing lines: "I can add X", "Want me to Y?"
  const offers: string[] = []
  const re = /\b(?:I can(?: also)?|I could|Want me to|Should I|If you want,? I can|Tell me and I(?:'ll| will))\s+([^.?!]{6,140})[.?!]/gi
  for (const m of lines.slice(-8).join(' ').matchAll(re)) {
    const t = cleanMd(m[1] ?? '')
    if (t) offers.push(t.charAt(0).toUpperCase() + t.slice(1))
  }
  return [...new Set(offers)].slice(0, NEXT_MAX)
}

type Graded = { ideas: string[]; ideaGrades: number[]; optionGrades: Map<number, number> }

/** Reads "IDEA <grade> <text>" and "OPTION <n> <grade>" lines; a bare line counts as an ungraded idea. */
function parseGraded(text: string): Graded {
  const out: Graded = { ideas: [], ideaGrades: [], optionGrades: new Map() }
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\*\*|`/g, '').trim()
    const option = /^OPTION\s+(\d+)\s+([1-3])\b/i.exec(line)
    if (option) { out.optionGrades.set(Number(option[1]) - 1, Number(option[2])); continue }
    const idea = /^IDEA\s+([1-3])\s+(.+)$/i.exec(line)
    const bare = line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '')
    if (idea?.[2]) { out.ideas.push(idea[2].trim()); out.ideaGrades.push(Number(idea[1])) }
    else if (bare.length > 3 && !/^(IDEAS?|OPTIONS?)\b/i.test(bare)) { out.ideas.push(bare); out.ideaGrades.push(0) }
  }
  out.ideas = out.ideas.slice(0, 3)
  out.ideaGrades = out.ideaGrades.slice(0, 3)
  return out
}

/** Tier 3, on request only: green/yellow cache → ask over the cached conversation; red/cold → Haiku on a digest. */
/** Ideas over the cached conversation (cheap reads) while it pays off; SMART_MODEL on a digest when the limit is high or the cache nearly gone. */
function suggestVia(c: CacheState, l: LimitState, at: number): 'cache' | 'smart' {
  const isLimitHigh = (l.percent ?? 0) >= IDEAS_SMART_LIMIT_PCT
  return !isLimitHigh && cacheShare(c, l, at) >= IDEAS_SMART_CACHE_SHARE ? 'cache' : 'smart'
}

const shortModel = (id: string | null) =>
  id ? id.replace(/^claude-/, '').replace(/-\d{8}$/, '') : 'session model'

async function suggestWithModel($: Engine, cwd: string) {
  const [n, c, l] = await Promise.all([read($, nextSteps), read($, cache), read($, limit)])
  if (n.aiStatus !== 'idle') return // once per turn
  if (await read($, demo)) return // demo mode never spends tokens
  const offered = n.fromAnswer.length
    ? `\n\nOptions already offered to the user (your ideas must be different; grade these too):\n${n.fromAnswer.map((t, i) => `${i + 1}. ${cleanMd(t)}`).join('\n')}`
    : ''
  const format = [
    '\n\nReply with exactly these lines and nothing else:',
    'IDEA <grade> <idea>   (3 lines)',
    n.fromAnswer.length ? 'OPTION <number> <grade>   (one line per already offered option)' : '',
  ].filter(Boolean).join('\n')
  const ask = `${SUGGEST_PROMPT} ${GRADE_RULES}${offered}${format}`
  let via = suggestVia(c, l, await $.clock.now())
  await update($, nextSteps, (s): NextState => ({ ...s, aiStatus: 'loading', aiVia: via }))

  let text: string | null = null
  if (via === 'cache') {
    const r = await $.model.fork({ prompt: ask })
    if (r.isAnswered) text = r.text
    else via = 'smart' // nothing to fork, or it failed: fall back to the digest
  }
  if (text === null) {
    const stored = (await $.store.get(storeKey(cwd))) as Stored | undefined
    let status = ''
    try { status = (await runGit($, ['status', '--short'])).stdout.split('\n').slice(0, 30).join('\n') } catch {}
    const r = await $.model.complete({
      model: SMART_MODEL,
      effort: 'low',
      maxTokens: 2000, // thinking counts toward it
      timeoutMs: 30_000,
      system: 'You help a developer decide what to ask their coding agent next.',
      prompt: `${ask}\n\nThe developer's recent requests:\n${(stored?.prompts ?? []).map(p => `- ${p}`).join('\n')}\n\nEnd of the agent's last answer:\n${n.answerTail}\n\nUncommitted files:\n${status || '(none)'}`,
    })
    if (r.isAnswered) text = r.text
  }
  const g = text ? parseGraded(text) : { ideas: [], ideaGrades: [], optionGrades: new Map<number, number>() }
  await update($, nextSteps, (s): NextState => ({
    ...s,
    ai: g.ideas,
    aiGrades: g.ideaGrades,
    optionGrades: s.fromAnswer.map((_, i) => g.optionGrades.get(i) ?? s.optionGrades[i] ?? 0),
    aiVia: via,
    aiStatus: g.ideas.length ? 'done' : 'error',
  }))
}

// ── work report ─────────────────────────────────────────────────

const REPORT_GOLD = '#F2C46D'
const REPORT_COLORS = ['#EE9D5B', '#6a6ae4', '#4fb38a', '#F7D35C', '#e34a9e', '#5bb6ee']
const reportKey = (year: number) => `report:${year}`
const EMPTY_DAY: ReportDay = { tasks: 0, aiMs: 0, usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, weighted: 0, sessions: [], models: {}, projects: {} }
type ReportYear = Record<string, ReportDay> // 'MM-DD' → the day

/** A local date as the report keys it, and its year. Days step at local noon, so a clock change can't skip one. */
const dayKey = (d: Date) => `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const localNoon = (at: number) => { const d = new Date(at); d.setHours(12, 0, 0, 0); return d }

/** Adds one turn to today's record: a typed task's count, time, cost and tokens; a helper's tokens and cost alone. */
async function recordReport($: Engine, add: Partial<ReportDay> & { model?: string; project?: string; session?: number }) {
  try {
    const now = new Date(await $.clock.now())
    const key = reportKey(now.getFullYear())
    const year = ((await $.store.get(key)) as ReportYear | undefined) ?? {}
    const day = year[dayKey(now)] ?? EMPTY_DAY
    const tokens = (add.input ?? 0) + (add.output ?? 0) + (add.cacheRead ?? 0) + (add.cacheWrite ?? 0)
    const models = { ...day.models }
    if (add.model && (add.tasks || add.usd || tokens || add.aiMs)) {
      const m = models[add.model] ?? { tasks: 0, usd: 0 }
      models[add.model] = {
        tasks: m.tasks + (add.tasks ?? 0), usd: m.usd + (add.usd ?? 0), tokens: (m.tokens ?? 0) + tokens, ms: (m.ms ?? 0) + (add.aiMs ?? 0),
      }
    }
    // The turn's time, spread over the local hours it ran in (it ended now). A turn that began
    // yesterday keeps only today's part in today's hours.
    const hours = [...(day.hours ?? Array.from({ length: 24 }, () => 0))]
    let left = add.aiMs ?? 0
    let end = now.getTime()
    while (left > 0) {
      const hourStart = new Date(end)
      hourStart.setMinutes(0, 0, 0)
      if (hourStart.getDate() !== now.getDate()) break
      const part = Math.min(left, end - hourStart.getTime() + 1)
      hours[hourStart.getHours()] = (hours[hourStart.getHours()] ?? 0) + part
      left -= part
      end = hourStart.getTime() - 1
    }
    const projects = { ...day.projects }
    if (add.project && add.tasks) projects[add.project] = (projects[add.project] ?? 0) + add.tasks
    const projectTokens = { ...day.projectTokens }
    if (add.project && tokens) projectTokens[add.project] = (projectTokens[add.project] ?? 0) + tokens
    const next: ReportDay = {
      tasks: day.tasks + (add.tasks ?? 0),
      aiMs: day.aiMs + (add.aiMs ?? 0),
      usd: day.usd + (add.usd ?? 0),
      input: day.input + (add.input ?? 0),
      output: day.output + (add.output ?? 0),
      cacheRead: day.cacheRead + (add.cacheRead ?? 0),
      cacheWrite: day.cacheWrite + (add.cacheWrite ?? 0),
      weighted: day.weighted + (add.weighted ?? 0),
      sessions: add.session !== undefined && !day.sessions.includes(add.session) ? [...day.sessions, add.session] : day.sessions,
      models,
      projects,
      projectTokens,
      hours,
      longestMs: add.tasks ? Math.max(day.longestMs ?? 0, add.aiMs ?? 0) : day.longestMs ?? 0,
    }
    await $.store.set(key, { ...year, [dayKey(now)]: next })
  } catch {}
}

/** A turn's tokens, and the same weighted by their API price ratios (for what the cache saved). */
function turnTokens(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, ttlMin: number) {
  const writeRatio = ttlMin >= 60 ? 2 : 1.25 // a 1-hour cache write costs 2x input, a 5-minute one 1.25x
  return {
    input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens,
    weighted: u.input_tokens + 5 * u.output_tokens + writeRatio * u.cache_creation_input_tokens + 0.1 * u.cache_read_input_tokens,
  }
}

type ReportTab = 'today' | 'week' | 'month' | 'year'
type DayEntry = { date: Date; day: ReportDay | null }

/** `count` days ending on the day of `endAt`, oldest first, each with its local date. */
async function reportRange($: Engine, endAt: number, count: number): Promise<DayEntry[]> {
  const end = localNoon(endAt)
  const dates = Array.from({ length: count }, (_, i) => { const d = new Date(end); d.setDate(d.getDate() - (count - 1 - i)); return d })
  const years = [...new Set(dates.map(d => d.getFullYear()))]
  const stored = new Map(await Promise.all(years.map(async y => [y, ((await $.store.get(reportKey(y))) as ReportYear | undefined) ?? {}] as const)))
  return dates.map(date => ({ date, day: stored.get(date.getFullYear())?.[dayKey(date)] ?? null }))
}

/** The days of a tab ending on the day of `at`, oldest first: the year's run from its January 1. */
async function reportDays($: Engine, tab: ReportTab, at: number): Promise<DayEntry[]> {
  const today = localNoon(at)
  const count = tab === 'today' ? 1 : tab === 'week' ? 7 : tab === 'month' ? 30
    : Math.round((today.getTime() - new Date(today.getFullYear(), 0, 1, 12).getTime()) / 86_400_000) + 1
  return reportRange($, at, count)
}

/** When a tab's period ends, `offset` periods back (← →). A past year ends on its December 31. */
function reportPeriodAt(tab: ReportTab, at: number, offset: number): number {
  if (offset <= 0) return at
  const d = localNoon(at)
  if (tab === 'year') return new Date(d.getFullYear() - offset, 11, 31, 12).getTime()
  d.setDate(d.getDate() - offset * (tab === 'today' ? 1 : tab === 'week' ? 7 : 30))
  return d.getTime()
}

/** When the period before ends: for a year, the same date a year earlier, so a year so far meets the same days. */
function reportPrevAt(tab: ReportTab, periodAt: number): number {
  const d = localNoon(periodAt)
  if (tab === 'year') d.setFullYear(d.getFullYear() - 1)
  else d.setDate(d.getDate() - (tab === 'today' ? 1 : tab === 'week' ? 7 : 30))
  return d.getTime()
}

/**
 * A day's AI time by model. Days before v1.0.16 kept one total: it is split by each model's tasks
 * (or its cost, on a day of helpers alone).
 */
function dayModelMs(day: ReportDay): Record<string, number> {
  const entries = Object.entries(day.models)
  const out: Record<string, number> = {}
  let kept = 0
  for (const [m, v] of entries) if (v.ms) { out[m] = v.ms; kept += v.ms }
  const rest = day.aiMs - kept
  if (rest > day.aiMs * 0.01) {
    const pool = entries.filter(([, v]) => !v.ms)
    let weights = pool.map(([, v]) => v.tasks)
    if (!weights.some(w => w > 0)) weights = pool.map(([, v]) => v.usd)
    const total = weights.reduce((a, b) => a + b, 0)
    if (total > 0) pool.forEach(([m], i) => { out[m] = (out[m] ?? 0) + (rest * weights[i]!) / total })
  }
  return out
}

type ReportSum = {
  tasks: number; aiMs: number; usd: number; tokens: number
  input: number; cacheRead: number; cacheWrite: number; weighted: number
  /** The longest task, and whether every working day of the stretch kept one (days before v1.0.16 did not). */
  longestMs: number
  isLongestKnown: boolean
  sessions: Set<number>
  models: Record<string, { tasks: number; usd: number; tokens: number; ms: number }>
  projects: Record<string, number>
  projectTokens: Record<string, number>
  /** AI time by hour of the day, and whether any day of the stretch kept it. */
  hours: number[]
  hasHours: boolean
  /** Models and projects whose tokens are partly an estimate (days before v1.0.10). */
  guessed: Set<string>
  guessedProjects: Set<string>
}

/** A stretch of days added up. */
function reportSum(days: DayEntry[]): ReportSum {
  const t: ReportSum = {
    tasks: 0, aiMs: 0, usd: 0, tokens: 0, input: 0, cacheRead: 0, cacheWrite: 0, weighted: 0, longestMs: 0, isLongestKnown: true,
    sessions: new Set(), models: {}, projects: {}, projectTokens: {},
    hours: Array.from({ length: 24 }, () => 0), hasHours: false, guessed: new Set(), guessedProjects: new Set(),
  }
  for (const { day } of days) {
    if (!day) continue
    // The day's tokens not kept per model or project (days before v1.0.10) are split by its tasks:
    // exact where one model or project did all of it, an estimate (~) where several shared it.
    const dayTokens = day.input + day.output + day.cacheRead + day.cacheWrite
    const spread = <V,>(entries: [string, V][], kept: (v: V) => number, tasks: (v: V) => number, into: Record<string, number>, guessed: Set<string>) => {
      const rest = dayTokens - entries.reduce((n, [, v]) => n + kept(v), 0)
      const allTasks = entries.reduce((n, [, v]) => n + tasks(v), 0)
      const shared = entries.filter(([, v]) => tasks(v) > 0)
      for (const [k, v] of entries) {
        const extra = rest > dayTokens * 0.01 && allTasks > 0 ? (rest * tasks(v)) / allTasks : 0
        into[k] = (into[k] ?? 0) + kept(v) + extra
        if (extra > 0 && shared.length > 1) guessed.add(k)
      }
    }
    const modelTokens: Record<string, number> = {}
    spread(Object.entries(day.models), v => v.tokens ?? 0, v => v.tasks, modelTokens, t.guessed)
    const modelMs = dayModelMs(day)
    for (const [m, v] of Object.entries(day.models)) {
      const cur = t.models[m] ?? { tasks: 0, usd: 0, tokens: 0, ms: 0 }
      t.models[m] = { tasks: cur.tasks + v.tasks, usd: cur.usd + v.usd, tokens: cur.tokens + (modelTokens[m] ?? 0), ms: cur.ms + (modelMs[m] ?? 0) }
    }
    for (const [p, n] of Object.entries(day.projects)) t.projects[p] = (t.projects[p] ?? 0) + n
    const names = [...new Set([...Object.keys(day.projects), ...Object.keys(day.projectTokens ?? {})])]
    spread(names.map(p => [p, p] as [string, string]), p => day.projectTokens?.[p] ?? 0, p => day.projects[p] ?? 0, t.projectTokens, t.guessedProjects)
    for (const id of day.sessions) t.sessions.add(id)
    if (day.hours) {
      t.hasHours = true
      day.hours.forEach((ms, h) => { t.hours[h] = (t.hours[h] ?? 0) + ms })
    }
    t.tasks += day.tasks
    t.aiMs += day.aiMs
    t.usd += day.usd
    t.tokens += dayTokens
    t.input += day.input
    t.cacheRead += day.cacheRead
    t.cacheWrite += day.cacheWrite
    t.weighted += day.weighted
    t.longestMs = Math.max(t.longestMs, day.longestMs ?? 0)
    if (day.tasks > 0 && !day.longestMs) t.isLongestKnown = false
  }
  return t
}

/** Splits `cells` whole cells between the weights, by largest remainder, so they add up exactly. */
function spreadCells(weights: number[], cells: number): number[] {
  const total = weights.reduce((a, b) => a + b, 0)
  if (total <= 0 || cells <= 0) return weights.map(() => 0)
  const raw = weights.map(w => (w / total) * cells)
  const out = raw.map(Math.floor)
  let left = cells - out.reduce((a, b) => a + b, 0)
  for (const [, i] of raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0])) {
    if (left <= 0) break
    out[i] = out[i]! + 1
    left -= 1
  }
  return out
}

/** A model's color in the report, the same on every tab: Opus indigo, Sonnet sky, Haiku green, Fable pink. */
const reportModelColor = (model: string, i: number) => /opus/i.test(model) ? '#6a6ae4' : /sonnet/i.test(model) ? '#5bb6ee'
  : /haiku/i.test(model) ? '#4fb38a' : /fable/i.test(model) ? '#e34a9e' : REPORT_COLORS[i % REPORT_COLORS.length]!
const REPORT_PROJECT_COLORS = ['#EE9D5B', '#e34a9e', '#F7D35C', '#4fb38a', '#5bb6ee', '#6a6ae4']
/** Two `#rrggbb` colors mixed, `t` of the way from `a` to `b`. */
const mixColor = (a: string, b: string, t: number) => `#${[1, 3, 5].map(i =>
  Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t).toString(16).padStart(2, '0')).join('')}`

/** Days in a row with work, ending today (or yesterday, before today's first task). */
function reportStreak(days: { day: ReportDay | null }[]): number {
  let i = days.length - 1
  if (i >= 0 && !days[i]!.day?.tasks) i -= 1
  let streak = 0
  for (; i >= 0 && days[i]!.day?.tasks; i--) streak += 1
  return streak
}

const hoursShort = (ms: number) => (ms >= 3_600_000 ? `${+(ms / 3_600_000).toFixed(1)} h` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`)
/** The dollar sign, escaped: the plugin directory reads a bare dollar sign in the code as the capability object. */
const USD = '\u0024'
const usdShort = (usd: number) => (usd >= 1000 ? `${USD}${Math.round(usd).toLocaleString('en-US')}` : `${USD}${usd.toFixed(2)}`)
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

async function openReport($: Engine) {
  await update($, nextSteps, (s): NextState => ({ ...s, isOpen: false }))
  await update($, reportOffset, () => 0)
  await $.ui.open({ id: REPORT_PANE, title: 'Report', closeOnEscape: true }).catch(() => {})
}

// ── prompt upgrade (⇡) ──────────────────────────────────────────

const UPGRADE_GOLD = '#F2C46D'
let upgradeRun = 0 // each ⇡ press; an answer that comes back for an older one is dropped

const UPGRADE_QUESTIONS = [
  'The user typed the rough prompt below and wants it made better before sending it to you.',
  'Ask at most 3 multiple-choice questions whose answers would improve the result the most.',
  'Ask only what you cannot already tell from this conversation and project. Each question gets 2 to 4',
  'short options (6 words at most each). If no question would help, reply with the single word NONE.',
  'Reply with exactly these lines and nothing else:',
  'Q <question>',
  'O <option>   (2 to 4 lines after each Q)',
].join('\n')

const UPGRADE_REWRITE = [
  'Rewrite the user\'s rough prompt below into a better prompt for you, their coding agent.',
  'Rules: keep exactly what they meant. Add a clear goal, who or what it is for, the format of the result,',
  'and what done looks like. Use their answers below; leave out what they skipped. Never invent facts,',
  'names, numbers or prices: where something is unknown, write a [placeholder] in square brackets. Write it',
  'as one request they could have typed themselves, in plain language, in their language.',
  'Reply with exactly this and nothing else:',
  'PROMPT',
  '<the rewritten prompt, any number of lines>',
  'ADDED',
  '- <what you added, a few words>   (2 to 6 lines)',
].join('\n')

/** A short digest of the work for Claude Sonnet when the conversation's cache is cold. */
async function conversationDigest($: Engine, cwd: string): Promise<string> {
  const [stored, n] = await Promise.all([$.store.get(storeKey(cwd)) as Promise<Stored | undefined>, read($, nextSteps)])
  let status = ''
  try { status = (await runGit($, ['status', '--short'])).stdout.split('\n').slice(0, 30).join('\n') } catch {}
  return `The developer's recent requests:\n${(stored?.prompts ?? []).map(p => `- ${p}`).join('\n') || '(none)'}\n\nEnd of the agent's last answer:\n${n.answerTail || '(none)'}\n\nUncommitted files:\n${status || '(none)'}`
}

/** One question to the model: the conversation's own over its cache when that's cheap, else Sonnet on a digest. */
async function askUpgradeModel($: Engine, cwd: string, ask: string): Promise<{ text: string | null; via: string }> {
  const [c, l, at, model] = await Promise.all([read($, cache), read($, limit), $.clock.now(), $.session.model().catch(() => '')])
  if (suggestVia(c, l, at) === 'cache') {
    const r = await $.model.fork({ prompt: ask }).catch(() => null)
    if (r?.isAnswered) return { text: r.text, via: `${shortModel(model || null)} · from cache` }
  }
  const r = await $.model.complete({
    model: SMART_MODEL, effort: 'low', maxTokens: 3000, timeoutMs: 45_000,
    system: 'You help a developer turn a rough request into a clear prompt for their coding agent.',
    prompt: `${ask}\n\n${await conversationDigest($, cwd)}`,
  }).catch(() => null)
  return { text: r?.isAnswered ? r.text : null, via: `${shortModel(SMART_MODEL)} · ~3k` }
}

function parseQuestions(text: string): UpgradeQuestion[] {
  const out: UpgradeQuestion[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (/^Q\s+/.test(line)) out.push({ text: line.replace(/^Q\s+/, '').trim(), options: [], answer: null, isTyping: false })
    else if (/^O\s+/.test(line) && out.length) out[out.length - 1]!.options.push(line.replace(/^O\s+/, '').trim().slice(0, 48))
  }
  return out.filter(q => q.text && q.options.length >= 2).slice(0, 3).map(q => ({ ...q, options: q.options.slice(0, 4) }))
}

function parseRewrite(text: string): { rewrite: string; added: string[] } | null {
  const m = /PROMPT\s*\n([\s\S]*?)\n\s*ADDED\s*\n([\s\S]*)$/.exec(text.trim())
  const rewrite = (m ? m[1]! : text.replace(/^\s*PROMPT\s*\n/, '')).trim()
  if (!rewrite) return null
  const added = m ? m[2]!.split('\n').map(x => x.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean).slice(0, 6) : []
  return { rewrite, added }
}

const wordCount = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0)

/** ⇡: the prompt box's text goes to the upgrade pane; questions first. */
async function startUpgrade($: Engine, cwd: string) {
  const box = await $.prompt.read().catch(() => ({ text: '' }))
  const original = box.text.trim()
  if (!original) {
    $.ui.toast('Type a prompt first, then press ⇡')
    return
  }
  const run = ++upgradeRun
  await update($, upgrade, (): UpgradeState => ({ ...UPGRADE_IDLE, stage: 'reading', original }))
  void $.ui.open({ id: UPGRADE_PANE, title: 'Upgrade', closeOnEscape: true }).catch(() => {})
  const { text, via } = await askUpgradeModel($, cwd, `${UPGRADE_QUESTIONS}\n\nThe rough prompt:\n${original}`)
  if (run !== upgradeRun) return
  if (text === null) {
    await update($, upgrade, (u): UpgradeState => ({ ...u, stage: 'error', via, error: 'The questions could not be written.' }))
    return
  }
  const questions = /^\s*NONE\s*$/i.test(text) ? [] : parseQuestions(text)
  if (questions.length === 0) {
    await update($, upgrade, (u): UpgradeState => ({ ...u, via }))
    await rewriteUpgrade($, cwd)
    return
  }
  await update($, upgrade, (u): UpgradeState => ({ ...u, stage: 'questions', questions, via }))
}

/** One answer ('' skips); the last one answered starts the rewrite. */
async function answerUpgrade($: Engine, cwd: string, index: number, answer: string) {
  const u = await update($, upgrade, (cur): UpgradeState => ({
    ...cur, questions: cur.questions.map((q, i) => (i === index ? { ...q, answer, isTyping: false } : q)),
  }))
  if (u.stage === 'questions' && u.questions.every(q => q.answer !== null)) await rewriteUpgrade($, cwd)
}

async function rewriteUpgrade($: Engine, cwd: string) {
  const run = upgradeRun
  const u = await update($, upgrade, (cur): UpgradeState => ({ ...cur, stage: 'rewriting', error: null }))
  const answers = u.questions
    .filter(q => q.answer)
    .map(q => `- ${q.text} ${q.answer}`)
    .join('\n')
  const ask = `${UPGRADE_REWRITE}\n\nThe rough prompt:\n${u.original}${answers ? `\n\nTheir answers:\n${answers}` : ''}`
  const { text, via } = await askUpgradeModel($, cwd, ask)
  if (run !== upgradeRun) return
  const parsed = text ? parseRewrite(text) : null
  await update($, upgrade, (cur): UpgradeState => (parsed
    ? { ...cur, stage: 'review', rewrite: parsed.rewrite, added: parsed.added, via }
    : { ...cur, stage: 'error', via, error: 'The rewrite could not be written.' }))
}

/** Use it: the rewrite replaces the draft in the prompt box, not sent. */
async function useUpgrade($: Engine) {
  const u = await read($, upgrade)
  if (u.rewrite) await $.prompt.fill({ text: u.rewrite, mode: 'replace' })
  await closeUpgrade($)
}

/** Cancel / Close: the pane goes, the prompt box keeps what you typed. */
async function closeUpgrade($: Engine) {
  upgradeRun += 1
  await update($, upgrade, () => UPGRADE_IDLE)
  await $.ui.close({ id: UPGRADE_PANE }).catch(() => {})
}

// ── brief ───────────────────────────────────────────────────────

/** Everything a brief or a handoff note is written from: your handoff file, your last asks, Claude's last answer, git. */
async function briefMaterial($: Engine, cwd: string, stored: Stored | undefined): Promise<string> {
  const parts: string[] = []
  const handoff = await newestHandoff($, cwd)
  if (handoff) {
    try { parts.push(`Handoff file (${handoff.slice(cwd.length + 1)}):\n${String(await $.fs.read(handoff)).slice(0, 3000)}`) } catch {}
  }
  if (stored?.prompts.length) parts.push(`The developer's last requests, oldest first:\n${stored.prompts.map(p => `- ${p}`).join('\n')}`)
  if (stored?.answerTail) parts.push(`End of the coding agent's last answer:\n${stored.answerTail}`)
  if (stored?.options?.length) parts.push(`Options the agent offered at the end:\n${stored.options.map(o => `- ${cleanMd(o)}`).join('\n')}`)
  try {
    const log = await runGit($, ['log', '-5', '--format=%s'])
    if (log.exitCode === 0 && log.stdout.trim()) parts.push(`Last commits:\n${log.stdout.trim()}`)
    const status = await runGit($, ['status', '--short'])
    if (status.exitCode === 0 && status.stdout.trim()) parts.push(`Uncommitted files:\n${status.stdout.split('\n').slice(0, 20).join('\n')}`)
  } catch {}
  return parts.join('\n\n')
}

const BRIEF_PROMPT = [
  'Write a short "where you left off" brief for a developer coming back to this project.',
  'Use only what the material shows. Be concrete: name files, features and versions. Plain words, no markdown.',
  'Reply with exactly these lines and nothing else:',
  'GOAL <what they are working towards, one line>',
  'DONE <the most recent finished work, one line>',
  'NEXT <a concrete next step, phrased as a request to their coding agent>   (1 to 3 lines, most important first)',
].join('\n')

/** GOAL / DONE / NEXT lines from the model's reply. */
function parseBriefReply(text: string): BriefCache | null {
  const line = (tag: string) => text.split('\n').map(l => l.trim()).filter(l => l.toUpperCase().startsWith(`${tag} `)).map(l => l.slice(tag.length + 1).trim())
  const next = line('NEXT').slice(0, 3)
  const goal = line('GOAL')[0] ?? null
  if (!goal && !next.length) return null
  return { forAt: 0, goal, done: line('DONE')[0] ?? null, next }
}

/** Goal / Done / Next from a handoff note written in that shape (headings), or null. */
function noteSections(markdown: string): BriefCache | null {
  const sections: Record<string, string[]> = {}
  let current = ''
  for (const raw of markdown.split('\n')) {
    const heading = /^#{1,4}\s*(.+?)\s*$/.exec(raw)
    if (heading) { current = (heading[1] ?? '').toLowerCase(); sections[current] = []; continue }
    if (current && raw.trim()) (sections[current] ??= []).push(raw.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, ''))
  }
  const first = (name: string) => Object.entries(sections).find(([head]) => head.startsWith(name))?.[1] ?? []
  const next = first('next').slice(0, 3)
  const goal = first('goal')[0] ?? null
  if (!goal && !next.length) return null
  return { forAt: 0, goal, done: first('done')[0] ?? null, next }
}

/** The free part of the brief, shown at once; fillBrief adds Goal / Done / Next. Null when there is nothing to say. */
async function buildBrief($: Engine, cwd: string, stored: Stored | undefined, at: number): Promise<Brief | null> {
  const g = await refreshGit($)
  let commits: string[] = []
  try {
    const r = await runGit($, ['log', '-1', '--format=%s'])
    if (r.exitCode === 0) commits = r.stdout.trim().split('\n').filter(Boolean)
  } catch {}
  const hasHandoff = (await newestHandoff($, cwd)) !== null
  if (!stored?.prompts.length && !commits.length && !g.changed && !hasHandoff) return null
  return {
    project: cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd,
    awayHours: stored ? Math.round((at - stored.lastAt) / 3_600_000) : 0,
    goal: null,
    done: null,
    next: [],
    status: 'loading',
    branch: g.isRepo ? g.branch : null,
    ahead: g.ahead,
    commits,
    changed: g.changed,
  }
}

/**
 * Goal / Done / Next, cheapest first: a handoff note written after your last message (free),
 * a summary already made for the same point (free), else one SMART_MODEL call.
 */
async function fillBrief($: Engine, cwd: string, stored: Stored | undefined) {
  const forAt = stored?.lastAt ?? 0
  let found: BriefCache | null = null
  try {
    const notePath = `${cwd}/.claude/handoff.md`
    if (await $.fs.exists(notePath) && (await $.fs.stat(notePath)).mtimeMs >= forAt) {
      found = noteSections(String(await $.fs.read(notePath)))
    }
  } catch {}
  if (!found) {
    const cached = (await $.store.get(briefCacheKey(cwd))) as BriefCache | undefined
    if (cached && cached.forAt === forAt) found = cached
  }
  if (!found) {
    const material = await briefMaterial($, cwd, stored)
    if (material) {
      const r = await $.model.complete({
        model: SMART_MODEL, effort: 'low', maxTokens: 2000, timeoutMs: 30_000,
        system: 'You help a developer pick up their work where they left it.',
        prompt: `${BRIEF_PROMPT}\n\n${material}`,
      })
      if (r.isAnswered) found = parseBriefReply(r.text)
      if (found) await $.store.set(briefCacheKey(cwd), { ...found, forAt })
    }
  }
  // Nothing written: the handoff file's open items, or Claude's last options, still say what is next.
  const openItems = found?.next.length ? [] : await readHandoff($, cwd)
  const next = found?.next.length ? found.next : openItems.length ? openItems : (stored?.options ?? []).map(o => shortLabel(o, 90))
  const status: Brief['status'] = found || next.length ? 'done' : 'none'
  await update($, brief, b => b && { ...b, goal: found?.goal ?? null, done: found?.done ?? null, next, status })
}

async function showBrief($: Engine, b: Brief) {
  await update($, brief, () => b)
  await $.ui.open({ id: BRIEF_PANE, title: 'Where you left off' })
}

/** Builds, shows and fills the brief; nothing opens when there is nothing to say. */
async function openBrief($: Engine, cwd: string, stored: Stored | undefined, at: number, awayHours?: number) {
  const b = await buildBrief($, cwd, stored, at)
  if (!b) return false
  await showBrief($, awayHours === undefined ? b : { ...b, awayHours })
  await fillBrief($, cwd, stored)
  return true
}

// ── compaction ──────────────────────────────────────────────────

const NOTE_PROMPT = 'Write a handoff note so this work can continue after the context is compacted. Markdown only, no preamble. Sections: "## Goal" (one line), "## Done" (one line: the most recent finished work), "## Next" (1-3 "- " bullets, concrete, phrased as requests to the coding agent, most important first), "## Decisions" (max 5 "- " bullets).'

/**
 * Before compacting: a handoff note while the full transcript is still there (a fork over the cache).
 * Right after a resume there is nothing to fork yet: SMART_MODEL writes it from the same material as the brief.
 */
async function writeCompactNote($: Engine, cwd: string): Promise<boolean> {
  if (!cwd) return false
  let text = ''
  const r = await $.model.fork({ prompt: NOTE_PROMPT })
  if (r.isAnswered) text = r.text.trim()
  if (!text) {
    const stored = (await $.store.get(storeKey(cwd))) as Stored | undefined
    const material = await briefMaterial($, cwd, stored)
    if (!material) return false
    const s = await $.model.complete({
      model: SMART_MODEL, effort: 'low', maxTokens: 3000, timeoutMs: 30_000,
      system: 'You write handoff notes for a coding agent.',
      prompt: `${NOTE_PROMPT}\n\n${material}`,
    })
    if (s.isAnswered) text = s.text.trim()
  }
  if (!text) return false
  try {
    await $.fs.write(`${cwd}/.claude/handoff.md`, `<!-- oneliner ${new Date().toISOString()} -->\n${text}\n`)
    return true
  } catch { return false }
}

/** After compacting: the cache starts cold, and the brief shows Goal / Done / Next from the fresh note (no extra call). */
async function afterCompact($: Engine, cwd: string, messages: readonly { text: string }[], hasNote: boolean, tokensAfter?: number) {
  // Cold, not unknown: the strip keeps the cache part and says the next message writes it anew.
  await update($, cache, c => ({ ...c, lastTurnAt: 0, readPercent: null, resetReason: null }))
  // The status line keeps the last response's count until the next one: count the compacted conversation here (locally, free).
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    // The breakdown counts the whole window (system prompt, tools, memory, messages), as Claude's own meter does.
    // tokensAfter counts only the compacted messages, so it reads low: a fallback when no breakdown came back.
    const tokens = u.context.breakdown?.totalTokens ?? tokensAfter
    if (tokens !== undefined) {
      preCompactTokens = u.context.tokens ?? null
      const window = u.context.window || null
      await update($, context, c => ({ ...c, tokens, window: window ?? c.window, percent: (window ?? c.window) ? (tokens / (window ?? c.window)!) * 100 : c.percent }))
    }
  } catch {}
  void refreshLimit($)
  if (!cwd) return
  const stored = (await $.store.get(storeKey(cwd))) as Stored | undefined
  const at = await $.clock.now()
  if (hasNote) return void (await openBrief($, cwd, stored, at, 0))
  // No note: the compaction summary's pending tasks, if it has any. Never a paid call here.
  const fromSummary = summaryItems(messages.map(m => m.text).join('\n'))
  const b = fromSummary.length ? await buildBrief($, cwd, stored, at) : null
  if (b) await showBrief($, { ...b, awayHours: 0, next: fromSummary, status: 'done' })
}

/** The Compact button: runs /compact exactly as if typed, so Claude Code shows its own progress. */
async function compactNow($: Engine) {
  try {
    await $.command.run({ command: 'compact' })
  } catch {
    // Refused (e.g. mid-turn): leave it in the prompt box, one Enter away.
    void $.prompt.fill({ text: '/compact', mode: 'replace' })
  }
}

// ── register ────────────────────────────────────────────────────

export const register: Register = on => {
  let cwd = ''
  let editedThisTurn = false
  let lastPrompt = '' // what a limit error would have swallowed
  let offeredFor = '' // one resend offer per prompt
  // The cache timer runs from the START of a request (API docs), so remember when the last one started.
  let lastRequestAt: number | null = null
  let lastEffort: string | null = null // the effort the last main request used
  let demoTimer: { cancel: () => void } | null = null // /strip demo play
  let spawnedThisTask = 0 // helpers started since your last prompt, counted before each one starts (parallel calls race)
  let sessionModel = '' // the model you are on: what Fast & cheap steps down from
  let isTaskTurn = false // the running main turn answers a prompt you typed (a task for the report)
  let reportedCost: number | null = null // the conversation's cost when the report last counted it

  on('session.start', async ($, e, next) => {
    // The project root, not e.cwd: e.cwd follows Claude's shell cd, so a reload mid-conversation
    // would read launch.json, package.json and the git repo from a subfolder (web-polish: port 3000).
    cwd = (await $.session.root().catch(() => '')) || e.cwd
    startFolder = cwd
    isTurnRunning = false
    isPingTurn = false
    await update($, cache, x => (x.keepWarm || x.warmPings ? { ...x, keepWarm: false, warmPings: 0 } : x))
    // Only what the session needs before it starts is awaited, all at once; the strip's
    // readings fill in after, each part as soon as its own check answers.
    const [, saved, at] = await Promise.all([
      // Each command registers on its own: one refused name (say, a new built-in) must not stop the rest
      // of the session start, which loads every strip part.
      Promise.all(([
        { name: 'shipit', description: 'Commit (and optionally push) the working tree' },
        { name: 'brief', description: 'Show where you left off in this project' },
        { name: 'handoff', description: 'Update your handoff file (CURRENT.md / HANDOFF.md) from this conversation' },
        { name: 'limits', description: 'Show today\'s 5h limit usage and forecast' },
        { name: 'report', description: 'What Claude did for you: time, sessions and the API price, by day, week, month and year' },
        {
          name: 'strip',
          description: 'Turn strip parts on or off (all projects)',
          argumentHint: '[git|dev|limit|context|cache|agents|tools|all] or agents [1-20|auto] or demo [green|yellow|red|next|ideas|play|off] or reload [fresh]',
        },
      ] as const).map(c => $.command.register(c).catch(() => {}))),
      $.store.get(HIDDEN_KEY),
      $.clock.now(),
    ])
    await Promise.all([
      update($, hidden, () => (Array.isArray(saved) ? saved.filter(x => typeof x === 'string') : [])),
      update($, now, () => at),
    ])

    loadReadings($, cwd, at)
    void (async () => {
      const u = await read($, upgrade)
      if (u.stage === 'reading' || u.stage === 'rewriting') {
        await update($, upgrade, (cur): UpgradeState => ({ ...cur, stage: 'error', error: 'OneLiner reloaded during this step.' }))
      }
    })()
    void $.session.model().then(m => { sessionModel = m }).catch(() => {})
    void $.session.usage().then(async usage => {
      if (usage.cost) reportedCost = await conversationCost($, usage.startedAt, usage.cost.usd)
    }).catch(() => {})
    // A server stopped (or started) outside OneLiner shows within seconds: every 5 s while it runs
    // or starts, 15 s while down.
    let devTicks = 0
    $.clock.every(5_000, () => {
      devTicks += 1
      void (async () => {
        const d = await read($, dev)
        if (d.port === null) return
        if (d.status !== 'down' || devTicks % 3 === 0) await probeDev($)
      })()
    })
    // The helpers' timers tick every second, only while the agents panel is open and one is running.
    $.clock.every(1_000, () => {
      void (async () => {
        const a = await read($, agents)
        if (a.isOpen && a.helpers.some(helper => helper.status === 'running')) await update($, now, () => Date.now())
      })()
    })
    void (async () => {
      const stored = (await $.store.get(storeKey(cwd))) as Stored | undefined
      if (stored && (at - stored.lastAt) / 3_600_000 >= BRIEF_GAP_HOURS) await openBrief($, cwd, stored, at)
    })()

    let ticks = 0
    $.clock.every(TICK_MS, () => {
      ticks += 1
      void (async () => {
        await update($, now, () => Date.now())
        await Promise.all([
          probeDev($),
          refreshLimit($),
          keepWarmTick($),
          ticks % 5 === 0 ? fetchRemote($).then(() => refreshGit($)) : ticks % 2 === 0 ? refreshGit($) : null,
        ])
      })()
    })
    // Fast clock: redraws the cache countdown every 15 s, but only while the 5-minute cache applies.
    $.clock.every(FAST_TICK_MS, () => {
      void (async () => {
        const [c, l] = await Promise.all([read($, cache), read($, limit)])
        if (c.lastTurnAt !== null && cacheTtl(c, l) < CACHE_TTL_MIN) await update($, now, () => Date.now())
      })()
    })
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // A keep-warm ping: none of your prompt's bookkeeping (saved prompts, panels, task count).
    if (e.origin.kind === 'plugin' && e.text === KEEP_WARM_TEXT) {
      isPingTurn = true
      return next(e)
    }
    if (cwd && e.text.trim() && !e.text.startsWith('/')) {
      const key = storeKey(cwd)
      const stored = ((await $.store.get(key)) as Stored | undefined) ?? { lastAt: 0, prompts: [] }
      const prompts = [...stored.prompts, e.text.trim().replace(/\s+/g, ' ').slice(0, 300)].slice(-5)
      await $.store.set(key, { ...stored, lastAt: await $.clock.now(), prompts }) // keep cacheAt
    }
    editedThisTurn = false
    if (e.text.trim() && !e.text.startsWith('/')) lastPrompt = e.text
    if ((await $.ui.panes()).some(p => p.id === BRIEF_PANE)) void $.ui.close({ id: BRIEF_PANE })
    if ((await read($, nextSteps)).isOpen) await update($, nextSteps, s => ({ ...s, isOpen: false }))
    if (await read($, stripMenu)) await update($, stripMenu, () => false)
    if (await read($, isChangesOpen)) await update($, isChangesOpen, () => false)
    // A new task (your own prompt, not a helper's result coming back) starts the count again; while a cap
    // is set, Claude reads the split instruction beside the prompt.
    const isFromYou = !['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay'].includes(e.origin.kind)
    if (isFromYou && e.text.trim() && !e.text.startsWith('/')) {
      spawnedThisTask = 0
      isTaskTurn = true
      const a = await update($, agents, (s): AgentsState => ({ ...s, helpers: [] }))
      if (a.cap !== null) return next({ ...e, context: [...(e.context ?? []), helperInstruction(a.cap)] })
    }
    return next(e)
  })

  // Helper agents: never past the cap for this task; Fast & cheap starts them one model below yours.
  on('agent.spawn', async ($, e, next) => {
    const a = await read($, agents)
    if (e.parentModel) sessionModel = e.parentModel
    if (a.cap !== null && spawnedThisTask >= a.cap) {
      return { deny: `The helper cap for this task is ${a.cap}, and ${a.cap === 1 ? 'that helper has' : `all ${a.cap} have`} started. Carry on with them, or do the rest yourself.` }
    }
    spawnedThisTask += 1
    const below = a.model === 'fast' && !e.fork && !e.model ? stepDown(e.parentModel) : null
    const result = await next(below ? { ...e, model: below } : e)
    if (result.deny !== undefined) {
      spawnedThisTask -= 1
      return result
    }
    if (result.agentId) {
      const helper: Helper = { id: result.agentId, task: e.description || 'helper', startedAt: await $.clock.now(), endedAt: null, status: 'running' }
      await update($, agents, (s): AgentsState => ({ ...s, helpers: [...s.helpers, helper] }))
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) {
      if (e.usage) {
        const [c, l] = await Promise.all([read($, cache), read($, limit)])
        void recordReport($, { ...turnTokens(e.usage, cacheTtl(c, l)), model: e.usage.model || undefined, project: cwd ? baseName(cwd) : undefined })
      }
      // A helper's own turn ends it.
      const agentId = e.agentId
      const isFailed = e.reason === 'error' || e.isAborted
      const at = await $.clock.now()
      await update($, agents, (s): AgentsState => ({
        ...s, helpers: s.helpers.map(helper => (helper.id === agentId && helper.status === 'running' ? { ...helper, status: isFailed ? 'failed' : 'done', endedAt: at } : helper)),
      }))
      return result
    }
    void (async () => {
      // The main turn that used helpers ends the setting, once they are all back.
      const a = await read($, agents)
      if (!a.helpers.some(helper => helper.status === 'running')) {
        if (isArmed(a) && a.helpers.length > 0) await disarmAgents($)
        return
      }
      // A helper whose end never came through: the engine's own list says how it stands (gone from it: done).
      const list = await $.agent.list().catch(() => null)
      if (!list) return
      const at = await $.clock.now()
      const byId = new Map(list.map(x => [x.id, x.status]))
      const s = await update($, agents, (s): AgentsState => ({
        ...s,
        helpers: s.helpers.map(helper => {
          if (helper.status !== 'running') return helper
          const status = byId.get(helper.id)
          if (status === 'running' || status === 'pending' || status === 'waiting') return helper
          return { ...helper, status: status === 'failed' || status === 'killed' ? 'failed' : 'done', endedAt: at }
        }),
      }))
      // Still running (in the background): the main turn their results start ends it.
      if (isArmed(s) && s.helpers.length > 0 && !s.helpers.some(helper => helper.status === 'running')) await disarmAgents($)
    })()
    // Stopped (Esc), maybe to rewind: Claude Code may take the strip down and only draw it again on a
    // state change. A few redraws over the next seconds bring it straight back.
    if (e.isAborted) for (const ms of [1_000, 3_000, 8_000]) $.clock.after(ms, () => void update($, now, () => Date.now()))
    if (e.usage?.model) sessionModel = e.usage.model
    const wasPing = isPingTurn
    isPingTurn = false
    isTurnRunning = false
    {
      const wasTask = isTaskTurn && e.reason === 'answer' && !e.isAborted
      isTaskTurn = false
      const turnUsage = e.usage
      const durationMs = e.durationMs
      void (async () => {
        const usage = await $.session.usage().catch(() => null)
        const total = usage?.cost ? await conversationCost($, usage.startedAt, usage.cost.usd) : null
        const usd = total !== null && reportedCost !== null ? Math.max(0, total - reportedCost) : 0
        if (total !== null) reportedCost = total
        const [c, l] = await Promise.all([read($, cache), read($, limit)])
        await recordReport($, {
          ...(turnUsage ? turnTokens(turnUsage, cacheTtl(c, l)) : {}),
          usd,
          aiMs: durationMs,
          tasks: wasTask ? 1 : 0,
          model: turnUsage?.model ?? (sessionModel || undefined),
          project: cwd ? baseName(cwd) : undefined,
          session: usage?.startedAt,
        })
      })()
    }
    const options = extractNextSteps(e.answer)
    // A ping's "ok" leaves your last answer's next steps where they are.
    if (!wasPing) await update($, nextSteps, (): NextState => ({
      isOpen: false, fromAnswer: options, ai: [], aiGrades: [], optionGrades: options.map(recommendedGrade), aiStatus: 'idle', aiVia: null,
      answerTail: e.answer.slice(-1500), view: 'main', model: e.usage?.model ?? null,
    }))
    const at = await $.clock.now()
    const u = e.usage
    const total = u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : 0
    const readPercent = u && total > 0 ? Math.round((u.cache_read_input_tokens / total) * 100) : null
    const cacheFrom = lastRequestAt ?? at
    await update($, cache, c => ({ ...c, lastTurnAt: cacheFrom, readPercent: readPercent ?? c.readPercent, resetReason: null }))
    await update($, now, () => at)
    if (cwd) {
      const stored = ((await $.store.get(storeKey(cwd))) as Stored | undefined) ?? { lastAt: 0, prompts: [] }
      await $.store.set(storeKey(cwd), wasPing
        ? { ...stored, cacheAt: cacheFrom }
        : { ...stored, lastAt: at, cacheAt: cacheFrom, answerTail: e.answer.slice(-1500), options })
    }
    void Promise.all([refreshGit($), refreshLimit($), probeDev($)])
    if (editedThisTurn) {
      editedThisTurn = false
      // Give the dev server a moment to rebuild, then say whether the change made it.
      $.clock.after(REBUILD_CHECK_MS, () => void reportRebuild($))
    }
    return result
  })

  // A limit / credit error lands as a row of the conversation: catch it there and offer a resend.
  // Every main-thread model request: note when it starts (the cache timer's real start) and its effort.
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) {
      lastRequestAt = await $.clock.now()
      isTurnRunning = true
      turnRunningSince = lastRequestAt
      if (e.effort !== undefined) lastEffort = String(e.effort)
    }
    return yield* next(e)
  })

  // /effort and /fast change the request in a way that empties the conversation cache.
  on('command.run', async ($, e, next) => {
    const result = await next(e)
    const isCacheSetting = e.command === 'effort' || e.command === 'fast'
    const asked = e.args.trim().toLowerCase()
    // "/effort high" while already on high changes nothing; a bare /effort opens a picker, so assume a change.
    const isSameEffort = e.command === 'effort' && asked !== '' && asked === lastEffort
    if (isCacheSetting && !isSameEffort && !result.exitCode) void markCacheReset($, e.command === 'fast' ? 'fast mode' : 'effort')
    return result
  })

  // The same settings changed from a settings row (effort level, thinking, fast mode).
  on('config.set', async ($, e, next) => {
    const result = await next(e)
    if (/effort|thinking|fast/i.test(e.key) && JSON.stringify(e.value) !== JSON.stringify(e.previous)) {
      void markCacheReset($, /thinking/i.test(e.key) ? 'thinking' : /fast/i.test(e.key) ? 'fast mode' : 'effort')
    }
    return result
  })

  on('session.append', async ($, e, next) => {
    const result = await next(e)
    const msg = e.message as { type?: string; content?: unknown }
    if (!e.agentId && msg.type === 'assistant' && lastPrompt && offeredFor !== lastPrompt) {
      const content = msg.content
      const text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.map(b => (b as { text?: string }).text ?? '').join(' ') : ''
      if (LIMIT_ERROR.test(text)) {
        offeredFor = lastPrompt
        void offerResend($, text, lastPrompt)
      }
    }
    return result
  })

  // The app (re)attached to the session, e.g. after a rewind or a reconnect: draw the strip again now.
  on('session.attach', async ($, e, next) => {
    const result = await next(e)
    $.clock.after(500, () => void update($, now, () => Date.now()))
    return result
  })

  // Remember that Claude changed project files this turn (notes and docs don't count).
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if ('tool' in e && EDIT_TOOLS.has(e.tool) && !result.isError) {
      const path = String((e as { file_path?: string; notebook_path?: string }).file_path ?? (e as { notebook_path?: string }).notebook_path ?? '')
      if (!/\.(md|txt)$/i.test(path)) editedThisTurn = true
    }
    return result
  })

  on('session.compact', async ($, e, next) => {
    const isMain = !e.agentId && e.trigger !== 'precompute'
    const hasNote = isMain ? await writeCompactNote($, cwd).catch(() => false) : false
    const result = await next(e)
    if (isMain && result.skip === undefined) await afterCompact($, cwd, result.messages, hasNote, result.tokensAfter)
    return result
  })

  // Resume/fork: the engine knows how long the transcript sat idle and whether the cache expired.
  on('classic.SessionStart', async ($, e, next) => {
    if ((e.source === 'resume' || e.source === 'fork') && e.seconds_since_last_response !== undefined) {
      const at = await $.clock.now()
      const lastTurnAt = e.prompt_cache_likely_expired ? 0 : at - e.seconds_since_last_response * 1000
      await update($, cache, c => ({ ...c, lastTurnAt, readPercent: null }))
    }
    return next(e)
  })

  // Switching model: the engine reports the real cache lifetime, and the new model starts cold.
  on('classic.PreModelSwitch', async ($, e, next) => {
    await update($, cache, c => ({ ...c, reportedTtl: ttlMinutes(e.cache_ttl) }))
    if (e.prompt_cache_warm && e.context_tokens > 20_000) {
      $.ui.toast(`Switching to ${e.to_model} drops the warm cache: ${tokensShort(e.context_tokens)} tokens re-cached (~${USD}${e.estimated_cache_write_usd.toFixed(2)})`, { timeoutMs: 8000 })
    }
    return next(e)
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    const isFresh = e.source !== 'resume'
    await update($, cache, c => ({ ...c, reportedTtl: ttlMinutes(e.cache_ttl), ...(isFresh ? { lastTurnAt: 0, readPercent: null } : {}) }))
    return next(e)
  })

  on('command.run', { command: 'shipit' }, async $ => {
    await ship($)
    return {} // the pane or popup is the answer: no transcript line
  })

  on('command.run', { command: 'handoff' }, async $ => {
    void writeHandoff($, cwd)
    return { text: 'Writing the handoff from this conversation; you\'ll be asked before anything is saved.' }
  })

  on('command.run', { command: 'report' }, async $ => {
    void (async () => {
      try {
        if ((await $.ui.panes()).some(p => p.id === REPORT_PANE)) await $.ui.close({ id: REPORT_PANE })
        else await openReport($)
      } catch {}
    })()
    return {}
  })

  on('command.run', { command: 'limits' }, async $ => {
    // Answered at once, the pane opened after: a command that waits on its own pane may not answer.
    // A second /limits closes it.
    void (async () => {
      try {
        const isOpen = (await $.ui.panes()).some(p => p.id === LIMITS_PANE)
        if (isOpen) await $.ui.close({ id: LIMITS_PANE })
        else await $.ui.open({ id: LIMITS_PANE, title: '5h limit', closeOnEscape: true })
      } catch {
        $.ui.toast('The 5h limit chart could not open here: widen the window and try again')
      }
    })()
    return {} // the pane is the answer: no transcript line
  })

  on('ui.render', { component: 'Pane', requestId: LIMITS_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const [l, at] = await Promise.all([read($, limit), read($, now)])
    const history = ((await $.store.get(HISTORY_KEY)) as History | undefined) ?? { resetsAt: null, points: [] }
    const width = Math.max(20, Math.min(72, ((e.props as { bodyColumns?: number }).bodyColumns ?? 60) - 8))
    const close = <Button key="limits-close" role="dismiss" label="Close" onPress={() => void $.ui.close({ id: LIMITS_PANE })} />
    if (l.percent === null || !l.resetsAt) {
      return <Box flexDirection="column"><Text dimColor>No limit reading yet: it arrives with the next reply.</Text>{close}</Box>
    }
    const end = Date.parse(l.resetsAt)
    const start = end - WINDOW_MS
    const nowAt = at || Date.now()
    const fullAt = limitFullAt(l)
    const pace = (() => {
      const s = l.samples ?? []
      if (s.length < 2) return null
      const first = s[0]
      const last = s[s.length - 1]
      if (!first || !last) return null
      const span = last.at - first.at
      return span >= FORECAST_MIN_SPAN_MS ? ((last.pct - first.pct) / span) * 3_600_000 : null
    })()
    const points = history.resetsAt === l.resetsAt ? history.points : []
    // Each column is a slice of the 5h window: past → last reading; future → the forecast line.
    const past: (number | null)[] = []
    const future: (number | null)[] = []
    for (let i = 0; i < width; i++) {
      const t = start + ((i + 1) / width) * WINDOW_MS
      if (t <= nowAt) {
        const before = points.filter(p => p.at <= t)
        past.push(before[before.length - 1]?.pct ?? null)
        future.push(null)
      } else {
        past.push(null)
        future.push(pace !== null && pace > 0 ? Math.min(100, l.percent + (pace * (t - nowAt)) / 3_600_000) : null)
      }
    }
    const pastRows = barRows(past, 5)
    const futureRows = barRows(future, 5)
    const pct = Math.round(l.percent)
    const tone = pct >= LIMIT_RED_PCT ? 'error' : pct >= LIMIT_YELLOW_PCT ? 'warning' : 'success'
    const axis = ['100', '', ' 50', '', '  0']
    const nowCol = Math.max(0, Math.min(width - 1, Math.floor(((nowAt - start) / WINDOW_MS) * width)))
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text color={tone} bold>5h {pct}%</Text>
          {pace !== null && <Text dimColor>· pace {pace >= 0 ? '+' : ''}{Math.round(pace)}%/h</Text>}
          {fullAt !== null
            ? <Text color="warning">· full ~{hhmmAt(fullAt)}</Text>
            : <Text dimColor>· won't fill before reset</Text>}
          <Text dimColor>· resets {hhmm(l.resetsAt)}</Text>
        </Box>
        {pastRows.map((row, r) => (
          <Box flexDirection="row">
            <Text dimColor>{(axis[r] ?? '').padStart(3)} │</Text>
            <Text color={tone}>{row.slice(0, nowCol + 1)}</Text>
            <Text dimColor>{(futureRows[r] ?? '').slice(nowCol + 1)}</Text>
          </Box>
        ))}
        <Text dimColor>{'    └' + '─'.repeat(width)}</Text>
        <Box flexDirection="row" width={width + 5} justifyContent="space-between">
          <Text dimColor>{'     ' + hhmmAt(start)}</Text>
          <Text dimColor>now {hhmmAt(nowAt)}</Text>
          <Text dimColor>{hhmmAt(end)}</Text>
        </Box>
        {l.weekPercent !== null && <Text dimColor>7-day window: {Math.round(l.weekPercent)}%{l.weekResetsAt ? ` · resets ${new Date(l.weekResetsAt).toLocaleDateString()}` : ''}</Text>}
        {points.length < 3 && <Text dimColor italic>The chart fills in as readings arrive (one per few minutes while you work).</Text>}
        {close}
      </Box>
    )
  })

  on('command.run', { command: 'strip' }, async ($, e) => {
    const word = e.args.trim().toLowerCase()
    if (word === '') {
      await update($, nextSteps, s => ({ ...s, isOpen: false }))
      await update($, stripMenu, () => true)
      return { text: `Strip parts: press 1–${STRIP_PARTS.length} to switch one on or off, 0 to close.` }
    }
    if (word.startsWith('demo')) {
      const level = word.split(/\s+/)[1] ?? 'green'
      demoTimer?.cancel() // any new demo command stops a running play
      demoTimer = null
      if (level === 'play') {
        await update($, stripMenu, () => false)
        let i = 0
        const step = () => {
          const [lvl, ms] = DEMO_PLAY[i % DEMO_PLAY.length]!
          void update($, demo, () => lvl)
          demoTimer = $.clock.after(ms, () => { i = (i + 1) % DEMO_PLAY.length; step() })
        }
        step()
        return { text: 'Demo playing: green → yellow → red → next → ideas, looped. /strip demo off to stop.' }
      }
      if (level === 'off') {
        await update($, demo, () => null)
        return { text: 'Demo off: the strip shows your real values again.' }
      }
      if (!(DEMO_LEVELS as readonly string[]).includes(level)) {
        return { text: `Demo levels: ${DEMO_LEVELS.join(', ')}, play, or off.` }
      }
      await update($, stripMenu, () => false)
      await update($, demo, () => level)
      return { text: `Demo: ${level}. Sample values only; buttons are off. /strip demo off to exit.` }
    }
    if (word === 'reload' || word === 'reload fresh') {
      await reloadStrip($, cwd, word === 'reload fresh')
      return {}
    }
    if (word === 'agents' || word.startsWith('agents ')) {
      const arg = word.slice('agents'.length).trim()
      if (arg === '') {
        await update($, agents, a => ({ ...a, isOpen: true }))
        return {}
      }
      if (arg === 'auto' || arg === 'off') {
        await disarmAgents($)
        return { text: 'Helper agents: Auto, Claude decides.' }
      }
      const size = /^\d+$/.test(arg) ? Number(arg) : NaN
      if (!(size >= 1 && size <= AGENT_MAX)) return { text: `Helpers for the next task: a whole number from 1 to ${AGENT_MAX}, or auto. e.g. /strip agents 5` }
      await update($, agents, (a): AgentsState => ({ ...a, cap: size, isCustom: !AGENT_SIZES.includes(size) }))
      return { text: `Up to ${size} helper${size === 1 ? '' : 's'} for the next task, then back to Auto.` }
    }
    if (word === 'all' || word === 'reset') {
      await setHidden($, [])
      return { text: 'All strip parts are on.' }
    }
    const part = STRIP_PARTS.find(p => p.words.includes(word))
    if (!part) return { text: `Unknown part "${word}". Try: ${STRIP_PARTS.map(p => p.words[0]).join(', ')}, or all.` }
    const isNowHidden = await toggleHidden($, part.id)
    return { text: `${part.label} ${isNowHidden ? 'hidden' : 'shown'} (all projects).` }
  })

  on('command.run', { command: 'brief' }, async $ => {
    const stored = (await $.store.get(storeKey(cwd))) as Stored | undefined
    const isOpened = await openBrief($, cwd, stored, await $.clock.now())
    // Opened: the pane says it all, no transcript line. Nothing to show: say why.
    return isOpened ? {} : { text: 'Nothing to brief yet in this folder: no earlier messages, git history or handoff file.' }
  })

  // ── the strip ─────────────────────────────────────────────────

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A survey (on a desktop, also the card asking what to do next) holds the band: it stays
    // on top and the strip draws under it, instead of the strip going away until it's answered.
    const survey = e.props.hasSurvey ? await next(e) : null
    const { Box: Blank } = $.ui.resolve(e)
    const pass = async (): Promise<RenderElement> => survey ? <Blank /> : next(e)
    const strip = await (async (): Promise<RenderElement> => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const [hiddenParts, isMenuOpen, writingHandoff] = await Promise.all([read($, hidden), read($, stripMenu), read($, isWritingHandoff)])
    let [g, d, l, c, ctx, at, shipping, n] = await Promise.all([
      read($, git), read($, dev), read($, limit), read($, cache), read($, context), read($, now), read($, isShipping),
      read($, nextSteps),
    ])
    const demoLevel = (await read($, demo)) as DemoLevel | null
    const changesOpen = await read($, isChangesOpen)
    const isPickerOpen = (await read($, devPicker)) !== null
    const ag = await read($, agents)
    const agentsOpen = ag.isOpen
    const runningHelpers = ag.helpers.filter(helper => helper.status === 'running').length
    const upgradeStage = (await read($, upgrade)).stage
    const upgradeBusy = upgradeStage === 'reading' || upgradeStage === 'rewriting'
    if (demoLevel) ({ g, d, l, c, ctx, n } = demoFixture(demoLevel, at || Date.now(), n))
    // Past its reset the window is empty, even before the next turn reports a new reading.
    if (l.resetsAt && (at || Date.now()) >= Date.parse(l.resetsAt)) l = { ...l, percent: 0, resetsAt: null, samples: [] }
    if (l.weekResetsAt && (at || Date.now()) >= Date.parse(l.weekResetsAt)) l = { ...l, weekPercent: 0, weekResetsAt: null }
    const cols = e.props.bodyColumns
    const isTight = cols < 60

    type Seg = {
      id: string; text: string; color?: string; dim?: boolean
      extras?: { text: string; color?: string; dim?: boolean; drop?: number }[] // more numbers, each with its own color; `drop`: lower goes first when narrow
      button?: { label: string; onPress: () => void; plain?: true } // plain: an icon without the button frame
      detail?: string // revealed after the text while the pointer is over the part (desktop)
      detailMode?: 'push' | 'over' // push the parts to its right aside, or cover them to the strip's end
      buttons?: { label: string; onPress: () => void; plain?: true }[] // more buttons after `button`
      detailButtons?: { label: string; onPress: () => void; plain?: true }[] // actions offered only on hover
      isDetailButtonFirst?: true // hover buttons before the detail text, not after it (a detail that slides)
      toggle?: { label: string; onPress: () => void } // a plain ▾ / ▴ right after the text
      isActionFirst?: boolean // its buttons go before the text, outside its hover (git's ▴, dev's Start)
      isDetailShown?: boolean // the detail stays out, no hover needed (git's, while the changes panel is open)
    }
    const segs: Seg[] = []
    const segTextLen = (s: Seg) => s.text.length + (s.extras ?? []).reduce((n, x) => n + x.text.length, 0)

    // The changes panel and next take turns: opening one closes the other.
    const toggleChanges = () => void (async () => {
      const isOpening = !(await read($, isChangesOpen))
      if (isOpening) {
        await update($, nextSteps, (s): NextState => ({ ...s, isOpen: false }))
        await update($, stripMenu, () => false)
        await update($, agents, a => ({ ...a, isOpen: false }))
        void refreshGit($)
      }
      await update($, isChangesOpen, () => isOpening)
    })()

    // ⇄ on the dev part's hover: the server picker in a row under the strip, the other panels closed.
    const toggleDevPicker = () => void (async () => {
      const isOpening = !(await read($, devPicker))
      if (isOpening) {
        await update($, nextSteps, (s): NextState => ({ ...s, isOpen: false }))
        await update($, stripMenu, () => false)
        await update($, agents, a => ({ ...a, isOpen: false }))
        await update($, isChangesOpen, () => false)
      }
      await update($, devPicker, () => (isOpening ? { isTyping: false } : null))
    })()

    // git
    if (g.isRepo) {
      const dirty = g.changed > 0 || g.ahead > 0
      const isDiverged = g.ahead > 0 && g.behind > 0
      const isBroken = g.conflicts > 0 || g.operation !== null
      const parts = [g.branch]
      if (g.changed) parts.push(`${g.changed}Δ`)
      if (g.ahead) parts.push(`${g.ahead}↑`)
      if (g.behind) parts.push(`${g.behind}↓`)
      segs.push({
        id: 'git',
        text: shipping ? `${g.branch} shipping…`
          : isBroken ? `${g.branch} · ${g.operation ?? 'merge'}${g.conflicts ? ` ${g.conflicts}✗` : ''}`
          : isDiverged ? `${g.branch} · diverged ${g.ahead}↑${g.behind}↓`
          : dirty ? parts.join(isTight ? ' ' : ' · ') : `${g.branch} ✓`,
        color: isBroken || isDiverged ? 'error' : dirty || g.behind ? 'warning' : g.hasUpstream ? 'success' : undefined,
        dim: !isBroken && !isDiverged && !dirty && !g.behind && !g.hasUpstream,
        // Ship lives in the changes panel (▴), not on the strip.
        detail: [
          // One file: its name and line counts. More: how many, and the lines over all of them
          // (what's to push or pull is already on the strip).
          g.changed === 1 && g.stats?.[0] ? fileLine(g.stats[0])
            : g.changed > 1 ? `${g.changed} edits${g.added || g.removed ? ` +${g.added ?? 0} −${g.removed ?? 0}` : ''}` : '',
          !g.hasUpstream ? 'not on a remote yet' : '',
          // The last commit's files by name, and how long ago.
          g.lastFiles?.length
            ? `last: ${g.lastFiles.join(', ')}${g.lastFilesMore ? ` +${g.lastFilesMore} more` : ''}${g.lastAt ? ` · ${shortAge(at - g.lastAt * 1000)} ago` : ''}`
            : '',
        ].filter(Boolean).join(' · '),
        detailMode: 'push',
        toggle: { label: changesOpen ? '▾' : '▴', onPress: toggleChanges },
        isActionFirst: true,
        isDetailShown: changesOpen,
      })
    }

    // dev server
    if (d.port !== null) {
      const map = {
        up: { text: `:${d.port}`, color: 'success' },
        down: { text: `:${d.port}`, dim: true }, // Start beside it says it's down
        starting: { text: `:${d.port} starting…`, dim: true },
        error: { text: isTight ? 'build ✗' : `build error`, color: 'error' },
        none: { text: '', dim: true },
      } as const
      const s = map[d.status]
      segs.push({
        id: 'dev', text: s.text, color: 'color' in s ? s.color : undefined, dim: 'dim' in s && s.dim,
        button: d.status === 'down' ? { label: 'Start', plain: true as const, onPress: () => void startDev($, cwd) } : undefined,
        isActionFirst: true,
        detail: d.status === 'error' ? (d.error ?? 'see the dev server output')
          : d.status === 'up' ? `http://localhost:${d.port}`
          : d.status === 'starting' ? `localhost:${d.port}`
          : d.status === 'down' ? `localhost:${d.port} is not running` : '',
        // While it runs: ■ stops it, ↻ stops and starts it again. Always: ⇄ picks another server or port.
        detailButtons: [
          ...(d.status === 'up' || d.status === 'error' || d.status === 'starting' ? [
            { label: '■', plain: true as const, onPress: () => void stopDev($, cwd) },
            { label: '↻', plain: true as const, onPress: () => void restartDev($, cwd) },
          ] : []),
          { label: '⇄', plain: true as const, onPress: toggleDevPicker },
        ],
        detailMode: 'push',
        isDetailShown: isPickerOpen, // ⇄ stays out while its panel is open, to close it again
      })
    }

    // limit
    if (l.percent !== null) {
      const pct = Math.round(l.percent)
      const tone = pct >= LIMIT_RED_PCT ? 'error' : pct >= LIMIT_YELLOW_PCT ? 'warning' : 'success'
      const hot = tone !== 'success'
      const minsLeft = l.resetsAt ? Math.max(0, Math.ceil((Date.parse(l.resetsAt) - at) / 60_000)) : null
      const fullAt = limitFullAt(l)
      // The fill forecast lives in the hover only (with the reset time), never twice side by side.
      const reset = minsLeft !== null && minsLeft < 60 ? ` · ${minsLeft} min`
        : hot && l.resetsAt && !isTight ? ` · ${hhmm(l.resetsAt)}` : ''
      const week = l.weekPercent !== null && l.weekPercent >= WEEK_SHOW_PCT ? Math.round(l.weekPercent) : null
      segs.push({
        id: 'limit',
        text: `5h ${pct}%${reset}`,
        color: tone,
        extras: week !== null
          ? [{ text: ` · 7d ${week}%`, color: week >= LIMIT_RED_PCT ? 'error' : 'warning', drop: 3 }]
          : undefined,
        // Close to the wall: offer to write the handoff while there's still room to, unless the conversation is still small.
        button: (tone === 'error' || (fullAt !== null && fullAt - at < 60 * 60_000)) && !writingHandoff && (ctx.percent ?? 0) >= HANDOFF_MIN_CTX_PCT
          ? { label: '📝', plain: true as const, onPress: () => void writeHandoff($, cwd) }
          : undefined,
        detail: [
          // Helpers each run a context of their own: say why the limit climbs while they work.
          runningHelpers > 0 ? `↑ ${runningHelpers} agent${runningHelpers === 1 ? '' : 's'}` : '',
          l.resetsAt ? `resets ${hhmm(l.resetsAt)}` : '',
          fullAt !== null ? `full ~${hhmmAt(fullAt)}` : '',
          l.weekPercent !== null ? `7d ${Math.round(l.weekPercent)}%` : '',
          ctx.usd ? `${USD}${ctx.usd.toFixed(2)}` : '',
        ].filter(Boolean).join(' · '),
      })
    }

    // context window
    const isContextRed = ctx.percent !== null && Math.round(ctx.percent) >= CONTEXT_RED_PCT
    if (ctx.percent !== null) {
      const pct = Math.round(ctx.percent)
      const k = ctx.tokens !== null && !isTight ? ` · ${tokensShort(ctx.tokens)}` : ''
      segs.push({
        id: 'context',
        text: `ctx ${pct}%${k}`,
        color: pct >= CONTEXT_RED_PCT ? 'error' : pct >= CONTEXT_YELLOW_PCT ? 'warning' : 'success',
        button: isContextRed && !writingHandoff ? { label: '📝', plain: true as const, onPress: () => void writeHandoff($, cwd) } : undefined,
        buttons: isContextRed ? [{ label: '♻️', plain: true as const, onPress: () => void compactNow($) }] : undefined,
        detail: [
          `${100 - pct}% free`,
          ctx.window ? `of ${tokensShort(ctx.window)}` : '',
        ].filter(Boolean).join(' '),
        // On hover at any fill: the same two, as icons (handoff, compact).
        detailButtons: isContextRed ? undefined : [
          ...(writingHandoff ? [] : [{ label: '📝', plain: true as const, onPress: () => void writeHandoff($, cwd) }]),
          { label: '♻️', plain: true as const, onPress: () => void compactNow($) },
        ],
        detailMode: 'push',
      })
    }

    // cache clock
    const ttl = cacheTtl(c, l)
    const isShort = ttl < CACHE_TTL_MIN
    const left = cacheMinutesLeft(c, ttl, at)
    if (left !== null) {
      const cold = left === 0 || c.resetReason != null
      const share = ((secsLeftExact(c, ttl, at) ?? 0) / 60) / ttl
      const timeTone = cold || share < CACHE_RED_SHARE ? 'error' : share < CACHE_GREEN_SHARE ? 'warning' : 'success'
      const readTone = c.readPercent === null ? undefined
        : c.readPercent >= READ_GREEN_PCT ? 'success' : c.readPercent >= READ_RED_PCT ? 'warning' : 'error'
      const of = isShort ? (isTight ? `/${ttl}` : ` of ${ttl}`) : ''
      const secs = isShort ? cacheSecondsLeft(c, ttl, at) : null
      const clock = secs !== null && secs < 120
        ? `${secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`}${of}${of ? 'm' : ''}`
        : `${left}${of}m`
      segs.push({
        id: 'cache',
        text: c.resetReason ? (isTight ? 'cache reset' : `cache reset · ${c.resetReason}`)
          : cold ? 'cache cold' : `${isTight ? '⏱' : 'cache '}${clock}`,
        color: timeTone,
        extras: [
          ...(!cold && c.keepWarm ? [{ text: ' 🔥' }] : []),
          ...(!cold && !isTight && c.readPercent !== null ? [{ text: ` · ${c.readPercent}% read`, color: readTone, drop: 2 }] : []),
          // A /model switch throws this warm cache away; say how much it would re-send.
          ...(!cold && cols >= SWITCH_HINT_COLS && share >= CACHE_RED_SHARE && (ctx.tokens ?? 0) >= SWITCH_HINT_TOKENS
            ? [{ text: ` · switch re-sends ${tokensShort(ctx.tokens ?? 0)}`, dim: true, drop: 1 }] : []),
        ],
        // On a small context, re-sending it costs less than a compaction (which reads it all and writes a summary).
        button: timeTone === 'error' && !isContextRed && !c.resetReason && (ctx.percent ?? 0) >= CACHE_COMPACT_MIN_PCT ? { label: '♻️', plain: true as const, onPress: () => void compactNow($) } : undefined,
        detail: [
          cold || c.resetReason
            ? `the next message re-sends ${ctx.tokens ? `~${tokensShort(ctx.tokens)}` : 'the conversation'} at full price`
            : c.lastTurnAt ? `expires ${hhmmAt(c.lastTurnAt + ttl * 60_000)}` : '',
          `${ttl}m lifetime${isShort ? ' (extra usage)' : ''}`,
          !cold && !isShort ? (c.keepWarm ? `kept warm · ${c.warmPings ?? 0}/${KEEP_WARM_MAX} pings` : '') : '',
        ].filter(Boolean).join(' · '),
        // Keep warm, 60-minute cache only: a ping 5 minutes before the end costs far less than rebuilding it.
        detailButtons: !cold && !isShort && !c.resetReason
          ? [{ label: '🔥', plain: true as const, onPress: () => void toggleKeepWarm($) }] : undefined,
        isDetailButtonFirst: true,
        detailMode: 'push',
      })
    }

    // next steps toggle
    const toggleNext = () => {
      void update($, isChangesOpen, () => false)
      void update($, agents, a => ({ ...a, isOpen: false }))
      void update($, nextSteps, (s): NextState => ({ ...s, isOpen: !s.isOpen, view: 'main' }))
    }
    const toggleAgents = () => void (async () => {
      const isOpening = !(await read($, agents)).isOpen
      if (isOpening) {
        await update($, nextSteps, (s): NextState => ({ ...s, isOpen: false }))
        await update($, stripMenu, () => false)
        await update($, isChangesOpen, () => false)
      }
      await update($, agents, a => ({ ...a, isOpen: isOpening }))
    })()
    if (!changesOpen && !agentsOpen) segs.push({
      id: 'next', text: '',
      button: { label: n.isOpen ? 'tools ▾' : n.fromAnswer.length ? `tools ${n.fromAnswer.length} ▴` : 'tools ▴', onPress: toggleNext },
    })

    if (demoLevel) {
      for (const s of segs) {
        if (s.button && s.id !== 'next') s.button = { ...s.button, onPress: () => $.ui.toast('Demo mode: buttons are off. /strip demo off to exit') }
        if (s.buttons) s.buttons = s.buttons.map(b => ({ ...b, onPress: () => $.ui.toast('Demo mode: buttons are off. /strip demo off to exit') }))
      }
    }

    // Narrow: first the optional extras (switch hint, then % read, then 7d), then whole parts:
    // dev, git, context, next. Limit + cache always stay.
    const width = (s: Seg) => s.text.length + (s.extras ?? []).reduce((w, x) => w + x.text.length, 0) + (s.button ? s.button.label.length + (s.button.plain ? 2 : 5) : 0)
      + (s.toggle ? 2 : 0)
      + (s.buttons ?? []).reduce((w, b) => w + b.label.length + (b.plain ? 2 : 5), 0) + 3
    // ⇡ and ◈ live in the tools panel. ◈ and its count come out beside tools only while helpers run,
    // a cap is set for the next task, or the agents panel is open: their room counts then.
    const isAgentsShown = !hiddenParts.includes('agents') && (runningHelpers > 0 || ag.cap !== null || agentsOpen)
    const agentsWidth = isAgentsShown ? 4 + (runningHelpers > 0 || ag.cap !== null ? 6 : 0) : 0
    const total = (list: Seg[]) => list.reduce((n, s) => n + width(s), agentsWidth)
    let shown = segs.filter(s => !hiddenParts.includes(s.id))
    for (const level of [1, 2, 3]) {
      if (total(shown) <= cols) break
      shown = shown.map(s => (s.extras ? { ...s, extras: s.extras.filter(x => x.drop !== level) } : s))
    }
    // Still too wide: shorter labels before losing any part.
    if (total(shown) > cols) shown = shown.map(compactSeg)
    // A dev part with Start goes last: it's the only way to start the server from here.
    const isDevActionable = shown.some(s => s.id === 'dev' && s.button)
    const dropOrder = isDevActionable ? ['git', 'context', 'next', 'dev'] : ['dev', 'git', 'context', 'next']
    for (const id of dropOrder) {
      if (total(shown) <= cols) break
      // git first shrinks to its branch (its color still says clean, dirty or broken), then goes.
      if (id === 'git' && g.branch) {
        const branch = g.branch.length > 16 ? `${g.branch.slice(0, 15)}…` : g.branch
        shown = shown.map(s => (s.id === 'git' ? { ...s, text: branch, extras: undefined } : s))
        if (total(shown) <= cols) break
      }
      shown = shown.filter(s => s.id !== id)
    }
    if (shown.length === 0 && !isMenuOpen) return pass() // all parts off: no strip, /strip still opens the panel

    // One Text per character, each a step along the gradient (surfaces have no gradient style).
    const gradient = (text: string, from: string, to: string) => {
      const chars = [...text]
      return (
        <Box flexDirection="row">
          {chars.map((ch, i) => <Text color={mixHex(from, to, chars.length > 1 ? i / (chars.length - 1) : 0)}>{ch}</Text>)}
        </Box>
      )
    }
    // A part's buttons, in a keyed box of their own. Before the text (git, dev): outside its hover, so
    // pointing at them never opens the detail. After the text (the rest): before the detail, so it never moves them.
    const actsOf = (s: Seg) => (s.button || s.toggle || (s.buttons ?? []).length > 0) && (
      <Box key={`${s.id}-acts`} flexDirection="row" gap={1} marginLeft={s.isActionFirst ? 0 : 1}>
        {/* A button and the panel's arrow sit tight together, no gap. */}
        {s.button && s.toggle && (
          <Box flexDirection="row">
            <Button key={`${s.id}-btn`} label={s.button.label} onPress={s.button.onPress} />
            <Button key={`${s.id}-toggle`} plain label={s.toggle.label} onPress={s.toggle.onPress} />
          </Box>
        )}
        {s.button && !s.toggle && <Button key={`${s.id}-btn`} plain={s.button.plain} label={s.button.label} onPress={s.button.onPress} />}
        {s.toggle && !s.button && <Button key={`${s.id}-toggle`} plain label={s.toggle.label} onPress={s.toggle.onPress} />}
        {(s.buttons ?? []).map((b, i) => <Button key={`${s.id}-btn-${i}`} plain={b.plain} label={b.label} onPress={b.onPress} />)}
      </Box>
    )
    // Segments on the left; the next button pinned to the right edge.
    const nextSeg = shown.find(s => s.id === 'next')
    const leftSegs = shown.filter(s => s.id !== 'next')
    // The room a part's hover detail has: what's left after the parts before it, itself and the right side.
    const detailRoom = (i: number) => {
      const s = leftSegs[i]!
      const before = leftSegs.slice(0, i + 1).reduce((n, x) => n + width(x), 0)
      const buttons = (s.detailButtons ?? []).reduce((n, b) => n + b.label.length + (b.plain ? 3 : 6), 0)
      return cols - agentsWidth - (nextSeg ? width(nextSeg) : 0) - before - buttons - 1
    }
    // A detail wider than its room slides (marquee.tsx) instead of being cut off.
    const slidingDetail = (s: Seg, text: string, room: number | '100%') => {
      if (e.surface !== 'terminal' && e.surface !== 'desktop') return null
      const { Client } = $.ui.resolve(e)
      return <Client key={`${s.id}-marquee`} module="./marquee.tsx" width={room} props={{ text, dim: true }} />
    }
    const hoverButtons = (s: Seg) => (s.detailButtons ?? []).length > 0 && (
      <Box key={`${s.id}-hover-btns`} flexDirection="row" gap={1} flexShrink={0}>
        {(s.detailButtons ?? []).map((b, i) => <Button key={`${s.id}-hover-btn-${i}`} plain={b.plain} label={b.label} onPress={b.onPress} />)}
      </Box>
    )
    const detailText = (s: Seg, i: number) => {
      // After hover buttons the text needs no separator: the buttons already set it apart.
      const text = s.isDetailButtonFirst && (s.detailButtons ?? []).length > 0 ? `${s.detail}` : ` · ${s.detail}`
      const room = detailRoom(i)
      // The last part's detail takes the free room to its right and measures it itself (a desktop
      // draws text narrower than a cell, so a count from the left comes out short).
      const slide = i === leftSegs.length - 1 ? slidingDetail(s, text, '100%')
        : room >= 8 && text.length > room ? slidingDetail(s, text, room)
        : null
      return slide ?? <Text dimColor wrap="truncate">{text}</Text>
    }
    const strip = (
      <Box flexDirection="row" width={cols} justifyContent="space-between">
        {/* Clipped at its edge: a long hover detail pushes the parts after it out of view, never into "next". */}
        <Box flexDirection="row" flexShrink={1} flexGrow={1} overflow="hidden">
        {leftSegs.map((s, i) => (
          // No gaps between parts: each part's hover area runs up to the next one, so crossing never drops the details.
          // The last one grows into the free room, which its hover detail can then fill.
          <Box key={s.id} flexDirection="row" gap={1} paddingRight={1} flexGrow={i === leftSegs.length - 1 ? 1 : 0}>
            {i > 0 && <Text dimColor>│</Text>}
            {s.isActionFirst && actsOf(s)}
            {/* Keyed: the hover scope is the text alone, so ▾ and the buttons beside it take a click without the details opening. */}
            <Box key={`${s.id}-main`} flexDirection="row" flexGrow={i === leftSegs.length - 1 ? 1 : 0}>
              {s.text !== '' && <Text color={s.color} dimColor={s.dim} wrap="truncate">{s.text}</Text>}
              {(s.extras ?? []).map(x => <Text color={x.color} dimColor={x.dim} wrap="truncate">{x.text}</Text>)}
              {!s.isActionFirst && actsOf(s)}
              {s.detail && (
                s.detailMode === 'over'
                  // Written over the parts to its right while hovered, on the same line: nothing moves.
                  ? <Box display="none" position="absolute" top={0} left={segTextLen(s)} width={s.detail.length + 3} backgroundColor={STRIP_FRAME_BG} hover={{ display: 'flex' }}>
                      <Text dimColor wrap="truncate">{` · ${s.detail}`}</Text>
                    </Box>
                  // Pushes the parts to its right aside while hovered.
                  : <Box display={s.isDetailShown ? 'flex' : 'none'} gap={1} flexGrow={i === leftSegs.length - 1 ? 1 : 0} hover={s.isDetailShown ? undefined : { display: 'flex' }}>
                      {/* Buttons at full size, before the text where the part asks for it (cache: there the moment you
                          hover, never pushed out by its sliding detail), else after it. The text takes the room left. */}
                      {s.isDetailButtonFirst && hoverButtons(s)}
                      <Box key={`${s.id}-hover-text`} flexDirection="row" flexGrow={1} flexShrink={1} overflow="hidden">
                        {detailText(s, i)}
                      </Box>
                      {!s.isDetailButtonFirst && hoverButtons(s)}
                    </Box>
              )}
            </Box>
          </Box>
        ))}
        </Box>
        <Box flexDirection="row" gap={1} flexShrink={0} marginLeft={1}>
          {/* ◈ (opened from tools) stays out here while it has something to say: the helpers working now,
              or the cap set for the next task, and its close while the agents panel is open. */}
          {isAgentsShown && (
            <Box flexDirection="row">
              <Button key="agents-btn" plain label={agentsOpen ? '◈ ▾' : '◈'} onPress={toggleAgents} />
              {runningHelpers > 0
                ? <Text color="success">{` ${runningHelpers}${ag.cap !== null ? `/${ag.cap}` : ''}`}</Text>
                : ag.cap !== null ? <Text color={AGENTS_ARMED_COLOR}>{` ${ag.cap}`}</Text> : null}
            </Box>
          )}
          {/* While the changes panel is open, its close sits where next's arrow does, as in the other panels. */}
          {changesOpen && (
            <Box flexDirection="row" gap={1}>
              <Text dimColor>changes</Text>
              <Button key="changes-close-btn" plain label=" ▾  " onPress={toggleChanges} />
            </Box>
          )}
          {nextSeg?.button && (
            // A Button can't be colored: "next" carries the gradient, the arrow is a full bracketed button.
            <Box flexDirection="row" gap={1}>
              {gradient(nextSeg.button.label.replace(/\s*[▾▴]$/, ''), IDEAS_FROM, IDEAS_TO)}
              <Button key="next-btn" plain label={n.isOpen ? ' ▾  ' : ' ▴  '} onPress={nextSeg.button.onPress} />
            </Box>
          )}
        </Box>
      </Box>
    )
    // ⇄'s server picker: a panel under the strip, drawn below with the others (rows, rule, actions).
    const picker = demoLevel ? null : await read($, devPicker)
    // A question in a row under the strip (Ship, resend): its options, the first one primary, and Cancel.
    const ask = demoLevel ? null : await read($, rowAsk)
    if (!n.isOpen && !isMenuOpen && !changesOpen && !agentsOpen && !picker && ask) {
      return (
        <Box flexDirection="column">
          {strip}
          <Box flexDirection="row" gap={1}>
            <Text dimColor wrap="truncate">{ask.text}</Text>
            {ask.options.map((option, i) => (
              <Button key={`ask-${i}`} variant={i === 0 ? 'primary' : undefined} label={option} onPress={() => void answerRow($, option)} />
            ))}
            <Button key="ask-cancel" label="Cancel" onPress={() => void answerRow($, null)} />
          </Box>
        </Box>
      )
    }
    // The handoff, one step at a time in a row under the strip: Write / Cancel, then start over from it or keep going.
    const step = demoLevel ? null : await read($, handoffStep)
    if (!n.isOpen && !isMenuOpen && !changesOpen && !agentsOpen && !picker && step) {
      const close = () => void update($, handoffStep, () => null)
      return (
        <Box flexDirection="column">
          {strip}
          {step.stage === 'draft' ? (
            <Box flexDirection="row" gap={1}>
              <Text dimColor>{`${step.name} ready · ${step.isNew ? `new file · ${step.added} lines` : `+${step.added} −${step.removed} lines`}`}</Text>
              <Button key="ho-write" variant="primary" label="Write" onPress={() => void saveHandoff($, cwd)} />
              <Button key="ho-cancel" label="Cancel" onPress={close} />
            </Box>
          ) : (
            <Box flexDirection="row" gap={1}>
              <Text dimColor>{`${step.name} saved`}</Text>
              <Button key="ho-continue" variant="primary" label="Clear & continue" onPress={() => void clearAfterHandoff($, step.name, true)} />
              <Button key="ho-clear" label="Clear" onPress={() => void clearAfterHandoff($, step.name, false)} />
              <Button key="ho-later" label="Not now" onPress={close} />
            </Box>
          )}
        </Box>
      )
    }
    if (!n.isOpen && !isMenuOpen && !changesOpen && !agentsOpen && !picker) return strip

    // The slide-up: picks fill the prompt (never send), 1–4 / s / 0 as hotkeys.
    const pick = (text: string) => {
      void $.prompt.fill({ text: cleanMd(text), mode: 'replace' })
      void update($, nextSteps, (s): NextState => ({ ...s, isOpen: false, view: 'main' }))
    }
    const goTo = (view: 'main' | 'suggest') => update($, nextSteps, s => ({ ...s, view }))
    const via = n.aiVia ?? suggestVia(c, l, at)
    const runsOn = via === 'cache'
      ? `${shortModel(n.model)} · from cache${ctx.tokens ? ` ~${tokensShort(ctx.tokens)}` : ''}`
      : `${shortModel(SMART_MODEL)} · ~3k`

    // Layout shared by both screens: a title row (meta on the right), indented rows, a thin rule, the exit row.
    const labelMax = Math.max(24, Math.min(64, cols - 12))
    const rule = <Text dimColor>{'  ' + '─'.repeat(Math.max(10, Math.min(cols - 4, labelMax + 6)))}</Text>
    const title = (left: string, right?: string, isGradient = false) => (
      <Box flexDirection="row" width={cols} justifyContent="space-between" marginTop={1}>
        {isGradient
          ? <Box flexDirection="row"><Text>{'  '}</Text>{gradient(left, IDEAS_FROM, IDEAS_TO)}</Box>
          : <Text dimColor>{'  ' + left}</Text>}
        {right ? <Text dimColor>{right + ' '}</Text> : null}
      </Box>
    )
    const row = (key: string, hotkey: string, label: string, onPress: () => void) => (
      <Box key={key} flexDirection="row" marginLeft={2}>
        <Button key={`${key}-b`} plain hotkey={hotkey} label={label} onPress={onPress} />
      </Box>
    )
    // A row whose text is styled: a small › button carries the hotkey and the click, the content beside it the color.
    const styledRow = (key: string, hotkey: string, content: RenderChildren, onPress: () => void) => (
      <Box key={key} flexDirection="row" marginLeft={2} gap={1}>
        <Button key={`${key}-b`} plain hotkey={hotkey} label="›" onPress={onPress} />
        {content}
      </Box>
    )
    // A Button has no text color of its own, so a graded 'text' row is a small › button + the colored label.
    const gradedRow = (key: string, hotkey: string, label: string, grade: number, onPress: () => void) => {
      const color = GRADE_COLORS[grade]
      if (!color) return row(key, hotkey, label, onPress)
      return GRADE_STYLE === 'dot' ? (
        <Box key={key} flexDirection="row" marginLeft={2} gap={1}>
          <Text color={color}>●</Text>
          <Button key={`${key}-b`} plain hotkey={hotkey} label={label} onPress={onPress} />
        </Box>
      ) : (
        <Box key={key} flexDirection="row" marginLeft={2} gap={1}>
          <Button key={`${key}-b`} plain hotkey={hotkey} label="›" onPress={onPress} />
          <Text color={color} wrap="truncate">{label}</Text>
        </Box>
      )
    }
    const note = (text: string) => <Box marginLeft={4}><Text dimColor italic>{text}</Text></Box>
    const credit = <Text color={CREDIT_COLOR}>{`v${VERSION} © deadraw `}</Text>

    // Agents (◈): how many helpers the next task may start and on which model, a seat for each, then
    // the helpers of this task with what each does and for how long. Armed until a task used them.
    if (agentsOpen) {
      const setCap = (cap: number | null, isCustom = false) => void update($, agents, (a): AgentsState => ({ ...a, cap, isCustom }))
      const setModel = (model: AgentsState['model']) => void update($, agents, (a): AgentsState => ({ ...a, model }))
      const below = stepDown(sessionModel)
      const customCap = ag.cap ?? 7
      const step = (by: number) => setCap(Math.min(AGENT_MAX, Math.max(1, customCap + by)), true)
      const chip = (key: string, label: string, isPicked: boolean, onPress: () => void) => (
        <Button key={key} variant={isPicked ? 'primary' : undefined} label={label} onPress={onPress} />
      )
      const done = ag.helpers.filter(helper => helper.status === 'done').length
      const failed = ag.helpers.filter(helper => helper.status === 'failed').length
      const taskMax = Math.max(16, Math.min(44, cols - 22, Math.max(...ag.helpers.map(helper => helper.task.length), 0) + 2))
      return (
        <Box flexDirection="column">
          {strip}
          {title('◈ agents', isArmed(ag) ? 'for the next task · then Auto' : 'Auto · Claude decides', true)}
          <Box flexDirection="row" gap={1} marginLeft={2}>
            <Box width={8} flexShrink={0}><Text dimColor>helpers</Text></Box>
            {chip('ag-auto', 'Auto', ag.cap === null, () => setCap(null))}
            {AGENT_SIZES.map(size => chip(`ag-${size}`, String(size), ag.cap === size && !ag.isCustom, () => setCap(size)))}
            {chip('ag-custom', ag.isCustom && ag.cap !== null ? `Custom ${ag.cap}` : 'Custom', ag.isCustom, () => setCap(customCap, true))}
          </Box>
          {ag.isCustom && (
            <Box flexDirection="row" gap={1} marginLeft={11} marginTop={1}>
              <Button key="ag-minus" label="−" onPress={() => step(-1)} />
              <Text bold>{String(customCap).padStart(2)}</Text>
              <Button key="ag-plus" label="+" onPress={() => step(1)} />
              <Text dimColor>{`1 to ${AGENT_MAX}`}</Text>
            </Box>
          )}
          {/* A line between the chip rows: buttons stacked tight clip each other on the desktop. */}
          <Box flexDirection="row" gap={1} marginLeft={2} marginTop={1}>
            <Box width={8} flexShrink={0}><Text dimColor>model</Text></Box>
            {chip('ag-same', 'Same model', ag.model === 'same', () => setModel('same'))}
            {chip('ag-fast', below ? `Fast & cheap · ${modelName(below)}` : 'Fast & cheap', ag.model === 'fast', () => setModel('fast'))}
          </Box>
          {ag.cap !== null && (
            // One colored seat per helper the task may start.
            <Box flexDirection="row" marginLeft={12}>
              {Array.from({ length: ag.cap }, (_, i) => <Text color={HELPER_COLORS[i % HELPER_COLORS.length]}>{'● '}</Text>)}
            </Box>
          )}
          {note(ag.cap === null
            ? 'Claude decides how many helpers, if any'
            : `up to ${ag.cap === 1 ? 'one helper' : `${ag.cap} helpers`}, in parallel where the work splits`)}
          {ag.model === 'fast' && !below && note('already on the smallest model: helpers run on it too')}
          {rule}
          {ag.helpers.length === 0 && note('no helpers in this task yet')}
          {ag.helpers.slice(0, 12).map((helper, i) => (
            <Box key={`helper-${i}`} flexDirection="row" marginLeft={2} gap={1}>
              <Text color={HELPER_COLORS[i % HELPER_COLORS.length]}>●</Text>
              <Box width={taskMax} flexShrink={0}><Text wrap="truncate" dimColor={helper.status !== 'running'}>{helper.task}</Text></Box>
              <Box width={6} flexShrink={0} justifyContent="flex-end"><Text dimColor>{helperClock(helper, at)}</Text></Box>
              {helper.status === 'done' ? <Text color="success">✓</Text>
                : helper.status === 'failed' ? <Text color="error">✕</Text>
                : <Text color="warning">…</Text>}
            </Box>
          ))}
          {ag.helpers.length > 12 && note(`+${ag.helpers.length - 12} more`)}
          {ag.helpers.length > 0 && note([
            runningHelpers ? `${runningHelpers} working` : '', done ? `${done} done` : '', failed ? `${failed} stuck` : '',
          ].filter(Boolean).join(' · '))}
          {/* No Close: ◈ ▾ on the strip closes the panel. */}
          {isArmed(ag) && rule}
          {isArmed(ag) && (
            <Box flexDirection="row" marginLeft={2}>
              <Button key="ag-reset" label="Back to Auto" onPress={() => void disarmAgents($)} />
            </Box>
          )}
        </Box>
      )
    }

    // Changes (git's ▾): each changed file with its line counts (a pick shows its diff), the commits
    // waiting to push, then Ship, the whole diff and a pull request.
    if (changesOpen) {
      const closeChanges = () => void update($, isChangesOpen, () => false)
      const stats = g.stats ?? []
      const paths = stats.map(s => s.path)
      const toPush = g.toPush ?? []
      const pathMax = Math.max(16, Math.min(48, cols - 24, Math.max(...stats.map(s => s.path.length), 0) + 2))
      const fitPath = (p: string) => (p.length > pathMax ? `…${p.slice(-(pathMax - 2))}` : p)
      // Fixed-width cells, so the numbers line up even where the font is proportional (desktop).
      const addW = Math.max(2, ...stats.map(s => `+${s.added}`.length))
      const delW = Math.max(2, ...stats.map(s => `−${s.removed}`.length))
      const canShip = (g.changed > 0 || g.ahead > 0) && !shipping
      const canPr = g.isRepo && !DEFAULT_BRANCHES.has(g.branch) && !g.conflicts && !g.operation && !shipping
      return (
        <Box flexDirection="column">
          {strip}
          {title('changes', [g.branch, g.ahead ? `${g.ahead} to push` : '', g.behind ? `${g.behind} to pull` : ''].filter(Boolean).join(' · '))}
          {stats.length === 0 && note('no changes since the last commit')}
          {stats.slice(0, 9).map((s, i) => styledRow(`ch-${i}`, String(i + 1), (
            <Box flexDirection="row">
              <Box width={pathMax} flexShrink={0}><Text wrap="truncate">{fitPath(s.path)}</Text></Box>
              {s.kind === 'edit' ? (
                <Box flexDirection="row" gap={1} flexShrink={0}>
                  <Box width={addW} justifyContent="flex-end"><Text color="success">{`+${s.added}`}</Text></Box>
                  <Box width={delW} justifyContent="flex-end"><Text color="error">{`−${s.removed}`}</Text></Box>
                </Box>
              ) : (
                <Box width={addW + 1 + delW} justifyContent="flex-end" flexShrink={0}><Text dimColor>{s.kind}</Text></Box>
              )}
            </Box>
          ), () => void openDiff($, paths, i)))}
          {stats.length > 9 && note(`+${stats.length - 9} more`)}
          {toPush.length > 0 && rule}
          {toPush.slice(0, 3).map((subject, i) => (
            <Box key={`push-${i}`} marginLeft={4}><Text dimColor wrap="truncate">{`↑ ${shortLabel(subject, labelMax)}`}</Text></Box>
          ))}
          {toPush.length > 3 && note(`+${toPush.length - 3} more to push`)}
          {rule}
          {/* No Close: "changes ▾" in the strip's right corner (or git's ▾) closes the panel. */}
          <Box flexDirection="row" gap={1} marginLeft={2}>
            {canShip && <Button key="ch-ship" variant="primary" label="Ship" onPress={() => { closeChanges(); void ship($) }} />}
            {stats.length > 0 && <Button key="ch-diff" label={`+${g.added ?? 0} −${g.removed ?? 0}`} onPress={() => void openDiff($, paths, 0)} />}
            {canPr && <Button key="ch-pr" label="Create PR" onPress={() => { closeChanges(); void createPr($) }} />}
          </Box>
        </Box>
      )
    }

    // /strip panel: one row per part, ● on / ○ off, saved for every project.
    if (isMenuOpen) {
      const closeMenu = () => void update($, stripMenu, () => false)
      return (
        <Box flexDirection="column">
          {strip}
          {title('strip parts', 'saved for all projects')}
          {STRIP_PARTS.map((p, i) => {
            const isOn = !hiddenParts.includes(p.id)
            return styledRow(`part-${p.id}`, String(i + 1), (
              <Box flexDirection="row" gap={1}>
                <Text color={isOn ? 'success' : undefined} dimColor={!isOn}>{isOn ? '●' : '○'}</Text>
                <Text dimColor={!isOn}>{p.label.padEnd(11)}</Text>
                <Text color={isOn ? 'success' : undefined} dimColor={!isOn}>{isOn ? 'on' : 'off'}</Text>
              </Box>
            ), () => void toggleHidden($, p.id))
          })}
          {rule}
          {styledRow('part-0', '0', <Text color="error">close</Text>, closeMenu)}
        </Box>
      )
    }

    // Dev server (⇄ on the dev part's hover): every server the project can run, one row each (● the
    // one in use, its port, where it comes from), then a port of your own, back to Auto, close.
    if (picker && !n.isOpen) {
      const stripElements = $.ui.resolve(e)
      const Input = 'Input' in stripElements ? stripElements.Input : null
      const [all, current, pick] = await Promise.all([
        devCandidates($, cwd), detectDev($, cwd),
        $.store.get(devPickKey(cwd)).catch(() => undefined) as Promise<DevPick | undefined>,
      ])
      const closePicker = () => void update($, devPicker, () => null)
      const usePort = (value: string) => {
        const port = Number(value.trim())
        if (!Number.isInteger(port) || port < 1 || port > 65535) { $.ui.toast('A port is a whole number from 1 to 65535'); return }
        if (current) void pickDev($, cwd, { id: current.id, port })
      }
      // Fixed-width cells, so the ports and sources line up where the font is proportional (desktop).
      const nameW = Math.max(10, Math.min(28, Math.max(...all.map(c => c.name.length), 0) + 2))
      const portW = 7
      const source = (c: DevCandidate) => (c.id.startsWith('launch:') ? 'launch.json' : 'npm run dev')
      const action = (key: string, label: string, onPress: () => void) => <Button key={key} plain label={label} onPress={onPress} />
      return (
        <Box flexDirection="column">
          {strip}
          {title('dev server', pick ? 'picked · saved for this project' : 'auto · the first one found')}
          {all.length === 0 && note('none found: add .claude/launch.json or a "dev" script')}
          {all.map((c, i) => {
            const isCurrent = current?.id === c.id
            const port = isCurrent ? current.port : c.port
            const isLive = isCurrent && d.status === 'up'
            return (
              <Box key={`dev-${i}`} flexDirection="row" marginLeft={2} gap={1}>
                <Button key={`dev-${i}-b`} plain label="›" onPress={() => void pickDev($, cwd, { id: c.id })} />
                <Text color={isCurrent ? 'success' : undefined} dimColor={!isCurrent}>{isCurrent ? '●' : '○'}</Text>
                <Box width={nameW} flexShrink={0}><Text wrap="truncate" dimColor={!isCurrent}>{c.name}</Text></Box>
                <Box width={portW} flexShrink={0}><Text color={isLive ? 'success' : isCurrent ? 'warning' : undefined} dimColor={!isCurrent}>{`:${port}`}</Text></Box>
                <Text dimColor wrap="truncate">{source(c)}</Text>
              </Box>
            )
          })}
          {picker.isTyping && Input && current && (
            <Box marginLeft={4} marginTop={1}>
              <Input key="dev-port-input" placeholder={`port for ${current.name}, then Enter`} autoFocus submitLabel="use" onSubmit={usePort} />
            </Box>
          )}
          {rule}
          <Box flexDirection="row" gap={2} marginLeft={2}>
            {Input && current && action('dev-port', '› other port', () => void update($, devPicker, () => ({ isTyping: true })))}
            {pick && action('dev-auto', '› auto', () => void pickDev($, cwd, null))}
            {action('dev-close', '› close', closePicker)}
          </Box>
        </Box>
      )
    }

    // Screen 2: three model suggestions. Generated once per turn; reopening shows the same three.
    if (n.view === 'suggest') {
      return (
        <Box flexDirection="column">
          {strip}
          {title('✦ ideas', runsOn, true)}
          {n.aiStatus === 'loading' && note('thinking…')}
          {n.aiStatus === 'error' && note('no ideas this time')}
          {n.ai.map((t, i) => gradedRow(`ai-${i}`, String(i + 1), shortLabel(t, labelMax), n.aiGrades?.[i] ?? 0, () => pick(t)))}
          {rule}
          <Box flexDirection="row" width={cols} justifyContent="space-between">
            {row('ai-0', '0', 'back', () => void goTo('main'))}
            {credit}
          </Box>
        </Box>
      )
    }

    // Screen 1: the options Claude offered in its last answer (free), shortened to labels.
    const openSuggest = () => {
      void goTo('suggest')
      void suggestWithModel($, cwd) // no-op when this turn's three already exist
    }
    return (
      <Box flexDirection="column">
        {strip}
        {title('next', n.fromAnswer.length ? 'from the last answer' : undefined, true)}
        {n.fromAnswer.length === 0 && note('no options in the last answer')}
        {n.fromAnswer.map((t, i) => gradedRow(`next-${i}`, String(i + 1), shortLabel(t, labelMax), n.optionGrades?.[i] ?? 0, () => pick(t)))}
        {rule}
        <Box flexDirection="row" width={cols} justifyContent="space-between">
          {styledRow('next-s', 's', gradient(n.aiStatus === 'done' ? `✦ ${n.ai.length} ideas` : '✦ 3 more ideas', IDEAS_FROM, IDEAS_TO), openSuggest)}
          {n.aiStatus !== 'done' ? <Text dimColor>{runsOn + ' '}</Text> : null}
        </Box>
        <Box flexDirection="row" width={cols} justifyContent="space-between">
          {styledRow('next-0', '0', <Text color="error">close</Text>, toggleNext)}
          <Box flexDirection="row" gap={1}>
            {/* The tools: ⇡ upgrades what you typed in the prompt box (in a pane of its own), ◈ opens the agents panel. */}
            {!hiddenParts.includes('upgrade') && (
              <Button key="next-upgrade" plain hotkey="u" label={upgradeBusy ? '⇡… upgrade' : '⇡ upgrade'} onPress={() => {
                void update($, nextSteps, (x): NextState => ({ ...x, isOpen: false }))
                void startUpgrade($, cwd)
              }} />
            )}
            {!hiddenParts.includes('agents') && <Button key="next-agents" plain hotkey="a" label="◈ agents" onPress={toggleAgents} />}
            <Button key="next-report" plain hotkey="r" label="▤ report" onPress={() => void openReport($)} />
            {credit}
          </Box>
        </Box>
      </Box>
    )
    })()
    if (!survey) return strip
    return (
      <Blank flexDirection="column">
        {survey}
        {strip}
      </Blank>
    )
  })

  // ── the brief pane ────────────────────────────────────────────

  on('ui.render', { component: 'Pane', requestId: BRIEF_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const b = await read($, brief)
    if (!b) return <Text dimColor>No brief yet.</Text>
    const fill = (step: string) => void $.prompt.fill({ text: step, mode: 'replace' })
    const firstStep = b.next[0]
    const label = (text: string) => <Box flexShrink={0} width={6}><Text dimColor>{text}</Text></Box>
    // A labelled line whose text wraps in full instead of being cut off.
    const line = (name: string, text: string, isDim = false) => (
      <Box flexDirection="row">{label(name)}<Box flexShrink={1}><Text dimColor={isDim} wrap="wrap">{text}</Text></Box></Box>
    )
    const repo = b.branch
      ? [b.branch, b.ahead ? `${b.ahead} unpushed` : '', b.changed ? `${b.changed} changed` : ''].filter(Boolean).join(' · ')
      : ''
    return (
      <Box flexDirection="column" gap={0}>
        <Text bold>{b.project}{b.awayHours ? ` · away ${b.awayHours}h` : ''}</Text>
        {b.status === 'loading' && <Text dimColor italic>  summarizing…</Text>}
        {b.goal && line('Goal', b.goal)}
        {b.done && line('Done', b.done)}
        {b.next.length > 0 && label('Next')}
        {b.next.map((step, i) => (
          // One step per line, stacked; the number is the button (and hotkey), the text wraps in full beside it.
          <Box key={`next-${i}`} flexDirection="row" gap={1} marginLeft={2}>
            <Box flexShrink={0}><Button key={`next-${i}-b`} plain hotkey={String(i + 1)} label="›" onPress={() => fill(step)} /></Box>
            <Box flexShrink={1}><Text wrap="wrap">{step}</Text></Box>
          </Box>
        ))}
        {b.status === 'none' && <Text dimColor>  Nothing open found.</Text>}
        {repo && line('Repo', repo, true)}
        {b.commits[0] && line('Last', b.commits[0], true)}
        <Box flexDirection="row" gap={1} marginTop={1}>
          {firstStep && <Button key="continue" variant="primary" label="Continue with 1" onPress={() => fill(firstStep)} />}
          <Button key="dismiss" role="dismiss" label="Dismiss" onPress={() => void $.ui.close({ id: BRIEF_PANE })} />
        </Box>
      </Box>
    )
  })

  // ── the report pane ───────────────────────────────────────────
  on('ui.render', { component: 'Pane', requestId: REPORT_PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Text, Button } = elements
    // The desktop draws SVG: there the report is one drawing, as the design has it; the terminal builds it from cells.
    const Svg = 'Svg' in elements ? elements.Svg : null
    const [tab, by, offset, at] = await Promise.all([read($, reportTab), read($, reportBy), read($, reportOffset), $.clock.now()])
    const width = Math.max(32, Math.min(96, ((e.props as { bodyColumns?: number }).bodyColumns ?? 72) - 4))
    const periodAt = reportPeriodAt(tab, at, offset)
    // The period, the one before it (for the ▲ ▼), its last 7 days (Today's chart) and two years back (records, streaks).
    const [days, prevDays, weekDays, history] = await Promise.all([
      reportDays($, tab, periodAt), reportDays($, tab, reportPrevAt(tab, periodAt)), reportRange($, periodAt, 7), reportRange($, periodAt, 730),
    ])
    const sum = reportSum(days)
    const prev = reportSum(prevDays)
    // What the tokens read from cache would have cost at the full input price, less what they did cost:
    // 0.9 of an input token each, at the price the period's own cost and tokens work out to.
    const cacheSaved = sum.weighted > 0 ? (sum.cacheRead * 0.9 * sum.usd) / sum.weighted : 0
    const promptTokens = sum.input + sum.cacheRead + sum.cacheWrite
    const cacheHit = (s: { input: number; cacheRead: number; cacheWrite: number }) => {
      const all = s.input + s.cacheRead + s.cacheWrite
      return all > 0 ? Math.round((s.cacheRead / all) * 100) : null
    }
    const first = days[0]!.date
    const last = days[days.length - 1]!.date
    const isByTokens = by === 'tokens'
    const GRAD_FROM = '#6a6ae4'
    const GRAD_TO = '#e34a9e'
    const TRACK = '#2e2e40'
    const GOOD = '#4fb38a'
    const BAD = '#e5534b'

    // ── words ──
    const dateLabel = tab === 'today'
      ? `${WEEKDAYS[last.getDay()]}, ${MONTHS[last.getMonth()]} ${last.getDate()}`
      : `${MONTHS[first.getMonth()]} ${first.getDate()} - ${MONTHS[last.getMonth()]} ${last.getDate()}${tab === 'year' ? `, ${last.getFullYear()}` : ''}`
    const title = tab === 'today'
      ? offset === 0 ? "TODAY'S WORK" : offset === 1 ? 'YESTERDAY' : `${WEEKDAYS[last.getDay()]!.toUpperCase()}, ${MONTHS[last.getMonth()]!.toUpperCase()} ${last.getDate()}`
      : tab === 'week' ? offset === 0 ? 'THIS WEEK' : offset === 1 ? 'LAST WEEK' : `${offset} WEEKS AGO`
      : tab === 'month' ? offset === 0 ? 'LAST 30 DAYS' : `30 DAYS TO ${MONTHS[last.getMonth()]!.toUpperCase()} ${last.getDate()}`
      : offset === 0 ? `${last.getFullYear()} SO FAR` : String(last.getFullYear())
    const vsLabel = tab === 'today' ? (offset === 0 ? 'vs yesterday' : 'vs the day before')
      : tab === 'week' ? (offset === 0 ? 'vs last week' : 'vs the week before')
      : tab === 'month' ? 'vs the 30 days before'
      : offset === 0 ? `vs ${last.getFullYear() - 1} by this date` : `vs ${last.getFullYear() - 1}`
    const tasksText = (n: number) => `${n} task${n === 1 ? '' : 's'}`
    const tokensText = (n: number, isGuessed: boolean) => (n > 0 ? `${isGuessed ? '~' : ''}${tokensShort(n)} tokens` : 'no tokens')
    const hourLabel = (hr: number) => `${String(hr).padStart(2, '0')}:00`
    const compactTime = (ms: number) => (ms >= 3_600_000 ? `${+(ms / 3_600_000).toFixed(1)}h` : `${Math.max(1, Math.round(ms / 60_000))}m`)
    /** ▲ or ▼ and the change in percent, green where the change is good; nothing without a figure to compare with. */
    const delta = (cur: number, before: number, isUpGood: boolean) => {
      if (before <= 0) return null
      const pct = Math.round(((cur - before) / before) * 100)
      if (pct === 0) return null
      return <Text color={pct > 0 === isUpGood ? GOOD : BAD}>{`${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`}</Text>
    }

    // ── drawing pieces ──
    // A line of exactly `w` cells (or the rest of the row): drawn long, clipped by its Box, so it never wraps
    // where the font's dashes are not one cell wide (the desktop app).
    const line = (key: string, w: number | null, char: string, color?: string, isDim = true) => (
      <Box key={key} width={w ?? undefined} flexGrow={w === null ? 1 : 0} flexShrink={w === null ? 1 : 0} overflow="hidden" height={1}>
        {/* Wrapped, not truncated (that adds "…"): the rest falls to a second row the 1-row Box never shows. */}
        <Text color={color} dimColor={isDim && !color} wrap="wrap">{char.repeat(Math.max(1, (w ?? width) * 2))}</Text>
      </Box>
    )
    const gradientText = (text: string) => (
      <Text bold>{[...text].map((ch, i, all) => <Text color={mixColor(GRAD_FROM, GRAD_TO, all.length > 1 ? i / (all.length - 1) : 0)}>{ch}</Text>)}</Text>
    )
    // The rule in six pieces stepping from indigo to pink: one colored glyph each would wrap on the desktop.
    const gradientLine = (key: string, w: number) => (
      <Box key={key} flexDirection="row" width={w} flexShrink={0}>
        {spreadCells([1, 1, 1, 1, 1, 1], w).map((cw, i) => (cw > 0 ? line(`${key}-${i}`, cw, '━', mixColor(GRAD_FROM, GRAD_TO, i / 5)) : null))}
      </Box>
    )
    const heading = (text: string, right?: RenderChildren) => (
      <Box flexDirection="row" marginTop={1} gap={1}>
        <Box flexShrink={0}><Text dimColor bold wrap="truncate">{text}</Text></Box>
        {line(`rule-${text}`, null, '─')}
        {right ? <Box flexShrink={0} flexDirection="row" gap={1}>{right}</Box> : null}
      </Box>
    )
    const blank = (key: string, w: number) => <Box key={key} width={w} height={1}><Text> </Text></Box>
    // Five shades for the heatmap and the hours: none, then indigo deepening to gold at the top.
    const SHADES = ['#262636', '#34347a', '#4d4db8', '#6a6ae4', REPORT_GOLD]
    const shade = (v: number, top: number) => {
      if (v <= 0 || top <= 0) return SHADES[0]!
      const r = v / top
      return r > 0.85 ? SHADES[4]! : r > 0.55 ? SHADES[3]! : r > 0.25 ? SHADES[2]! : SHADES[1]!
    }

    // ── header ──
    const tabs = (['today', 'week', 'month', 'year'] as const).map(t => (
      <Button key={`rep-${t}`} variant={t === tab ? 'primary' : undefined} label={t[0]!.toUpperCase() + t.slice(1)}
        onPress={() => void (async () => { await update($, reportTab, () => t); await update($, reportOffset, () => 0) })()} />
    ))
    // What the rows count: tasks (with the price), or tokens.
    const byButtons = (['tasks', 'tokens'] as const).map(b => (
      <Button key={`rep-by-${b}`} variant={b === by ? 'primary' : undefined}
        label={b[0]!.toUpperCase() + b.slice(1)} onPress={() => void update($, reportBy, () => b)} />
    ))
    const stepButtons = [
      <Button key="rep-prev" label="←" onPress={() => void update($, reportOffset, o => o + 1)} />,
      <Button key="rep-next" label="→" dimColor={offset === 0} onPress={() => void update($, reportOffset, o => Math.max(0, o - 1))} />,
    ]

    // ── tiles: AI time large, then cache, sessions, price and tokens two by two ──
    const isWide = width >= 66
    const isMid = width >= 44
    const bigW = isWide ? Math.floor(width * 0.42) : width
    const gridW = isWide ? width - bigW - 1 : width
    const cellW = isMid ? Math.floor((gridW - 1) / 2) : width
    const timeDelta = delta(sum.aiMs, prev.aiMs, true)
    const bigTile = (
      <Box key="t-time" flexDirection="column" borderStyle="round" borderDimColor width={bigW} height={isWide ? 8 : undefined} paddingX={1}>
        <Text dimColor bold>AI TIME</Text>
        <Box marginTop={isWide ? 1 : 0}><Text bold size="title" color={REPORT_GOLD}>{hoursShort(sum.aiMs)}</Text></Box>
        <Box marginTop={isWide ? 1 : 0}>
          <Text wrap="truncate">{timeDelta
            ? [timeDelta, <Text dimColor>{` ${vsLabel} (${hoursShort(prev.aiMs)})`}</Text>]
            : <Text dimColor>Claude working</Text>}</Text>
        </Box>
      </Box>
    )
    const small = (key: string, label: string, value: RenderChildren) => (
      <Box key={key} flexDirection="column" borderStyle="round" borderDimColor width={cellW} paddingX={1}>
        <Text dimColor bold wrap="truncate">{label}</Text>
        <Text wrap="truncate">{value}</Text>
      </Box>
    )
    const hit = cacheHit(sum)
    const priceDelta = delta(sum.usd, prev.usd, false)
    const smallTiles = [
      small('t-cache', 'SAVED BY CACHE', cacheSaved >= 0.01
        ? <Text bold color={GOOD}>{`~${usdShort(cacheSaved)}`}</Text>
        : <Text dimColor>nothing yet</Text>),
      small('t-sessions', 'SESSIONS', [
        <Text bold color="#6a6ae4">{String(sum.sessions.size)}</Text>, <Text dimColor>{` · ${tasksText(sum.tasks)}`}</Text>,
      ]),
      small('t-price', 'API PRICE', priceDelta ? [<Text bold>{usdShort(sum.usd)}</Text>, ' ', priceDelta] : <Text bold>{usdShort(sum.usd)}</Text>),
      small('t-tokens', 'TOKENS', [
        <Text bold>{tokensShort(sum.tokens)}</Text>, <Text dimColor>{hit !== null && promptTokens > 0 ? ` · ${hit}% cached` : ''}</Text>,
      ]),
    ]
    const tilesBlock = isMid ? (
      <Box flexDirection={isWide ? 'row' : 'column'} gap={isWide ? 1 : 0} marginTop={1}>
        {bigTile}
        <Box flexDirection="column" width={gridW}>
          <Box flexDirection="row" gap={1}>{smallTiles[0]}{smallTiles[1]}</Box>
          <Box flexDirection="row" gap={1}>{smallTiles[2]}{smallTiles[3]}</Box>
        </Box>
      </Box>
    ) : (
      <Box flexDirection="column" marginTop={1}>{bigTile}{smallTiles}</Box>
    )

    // ── the line under the tiles: busiest day, longest task, streak ──
    const bestDay = days.reduce((a, b) => ((b.day?.aiMs ?? 0) > (a.day?.aiMs ?? 0) ? b : a), days[0]!)
    const peakHour = sum.hasHours ? sum.hours.reduce((a, v, hr) => (v > (sum.hours[a] ?? 0) ? hr : a), 0) : -1
    const busiest = tab === 'today'
      ? (peakHour >= 0 && (sum.hours[peakHour] ?? 0) > 0 ? ['Busiest hour ', hourLabel(peakHour)] : null)
      : bestDay.day?.aiMs
        ? ['Busiest day ', tab === 'week' ? WEEKDAYS[bestDay.date.getDay()]! : `${MONTHS[bestDay.date.getMonth()]} ${bestDay.date.getDate()}`]
        : null
    const streak = offset === 0 ? reportStreak(history) : 0
    const facts: [string, string, string][] = [
      ...(busiest ? [[busiest[0]!, busiest[1]!, ''] as [string, string, string]] : []),
      ...(sum.longestMs > 0 && sum.isLongestKnown ? [['longest task ', hoursShort(sum.longestMs), ''] as [string, string, string]] : []),
      ...(streak >= 2 ? [['', `${streak} day streak`, ' 🔥'] as [string, string, string]] : []),
    ]

    // ── highlights ──
    // Each a text in three parts, the middle one bold.
    const highlights: { icon: string; parts: [string, string, string] }[] = []
    if (tab === 'year') {
      const months = MONTHS.map((name, m) => ({ name, ms: days.filter(d => d.date.getMonth() === m).reduce((t, d) => t + (d.day?.aiMs ?? 0), 0) }))
      const best = months.reduce((a, b) => (b.ms > a.ms ? b : a), months[0]!)
      if (best.ms > 0) highlights.push({ icon: '🏆', parts: ['Best month ', best.name, `, ${hoursShort(best.ms)} of AI time`] })
    } else if (tab !== 'month') {
      const recent = history.slice(-30)
      const recentMax = Math.max(0, ...recent.map(d => d.day?.aiMs ?? 0))
      const recentActive = recent.filter(d => d.day?.tasks).length
      const ms = bestDay.day?.aiMs ?? 0
      if (ms > 0 && ms >= recentMax && recentActive >= 3) {
        const when = tab === 'today' ? (offset === 0 ? 'today' : `on ${WEEKDAYS[bestDay.date.getDay()]}`) : `on ${WEEKDAYS[bestDay.date.getDay()]}`
        highlights.push({ icon: '🏆', parts: ['', `New record: ${hoursShort(ms)}`, ` ${when}, your longest day in 30 days`] })
      }
    }
    if (streak >= 2) {
      let bestStreak = 0
      let run = 0
      for (const d of history) { run = d.day?.tasks ? run + 1 : 0; bestStreak = Math.max(bestStreak, run) }
      highlights.push({ icon: '🔥', parts: streak >= bestStreak
        ? ['', `${streak} day streak`, ', your best yet']
        : ['', `${streak} day streak`, ` · ${bestStreak - streak + 1} more beats your best (${bestStreak})`] })
    }
    if (tab !== 'year' && hit !== null) {
      // This period's cache hit against every earlier period of the same length on record.
      const span = days.length
      const earlier: number[] = []
      for (let end = history.length - span; end - span >= 0; end -= span) {
        const pastHit = cacheHit(reportSum(history.slice(end - span, end)))
        if (pastHit !== null) earlier.push(pastHit)
      }
      if (earlier.length >= 2 && hit > Math.max(...earlier)) {
        const unit = tab === 'today' ? 'day' : tab === 'week' ? 'week' : '30 days'
        highlights.push({ icon: '⚡', parts: ['', `Cache hit ${hit}%`, `, your best ${unit} on record`] })
      }
    }

    // ── who did the work: a share bar, then each model ──
    const allModels = Object.entries(sum.models)
    const modelValue = (v: { tasks: number; tokens: number }) => (isByTokens ? v.tokens : v.tasks)
    const models = allModels.sort((a, b) => modelValue(b[1]) - modelValue(a[1]) || b[1].usd - a[1].usd).slice(0, 5)
    const modelTotal = allModels.reduce((t, [, v]) => t + modelValue(v), 0)
    // Each model keeps one color in the bar, the rows and the chart.
    const modelOrder = Object.entries(sum.models).sort((a, b) => b[1].ms - a[1].ms || b[1].tasks - a[1].tasks).map(([m]) => m)
    const colorOf = (m: string) => reportModelColor(m, Math.max(0, modelOrder.indexOf(m)))
    const shareCells = spreadCells([...models.map(([, v]) => modelValue(v)), Math.max(0, modelTotal - models.reduce((t, [, v]) => t + modelValue(v), 0))], width)
    const shareBar = (
      <Box flexDirection="row" width={width} height={1}>
        {models.map(([m], i) => (shareCells[i]! > 0
          ? <Box key={`rep-share-${m}`} width={shareCells[i]!} height={1} backgroundColor={colorOf(m)}><Text> </Text></Box>
          : null))}
        {shareCells[models.length]! > 0 && <Box key="rep-share-rest" width={shareCells[models.length]!} height={1} backgroundColor={TRACK}><Text> </Text></Box>}
      </Box>
    )
    const modelRows = models.map(([m, v]) => {
      const pct = modelTotal > 0 ? Math.round((modelValue(v) / modelTotal) * 100) : 0
      return (
        <Box key={`rep-m-${m}`} flexDirection="row" gap={1}>
          <Text color={colorOf(m)}>●</Text>
          <Box width={14} flexShrink={0}><Text bold wrap="truncate">{shortModel(m)}</Text></Box>
          {width >= 60 && <Box width={16} flexShrink={0}><Text dimColor wrap="truncate">{v.tasks > 0 ? `${usdShort(v.usd / v.tasks)} / task` : ''}</Text></Box>}
          <Box flexGrow={1} justifyContent="flex-end"><Text dimColor>{pct === 0 && modelValue(v) > 0 ? '<1%' : `${pct}%`}</Text></Box>
          <Box width={24} flexShrink={0} justifyContent="flex-end">
            <Text bold wrap="truncate">{`${isByTokens ? tokensText(v.tokens, sum.guessed.has(m)) : tasksText(v.tasks)} · ${usdShort(v.usd)}`}</Text>
          </Box>
        </Box>
      )
    })

    // ── where it went: each project on a track, its days as a sparkline, its change ──
    const projectNames = [...new Set([...Object.keys(sum.projects), ...Object.keys(sum.projectTokens)])]
    const projectValue = (p: string, s: ReportSum) => (isByTokens ? s.projectTokens[p] ?? 0 : s.projects[p] ?? 0)
    const projects = projectNames.filter(p => projectValue(p, sum) > 0).sort((a, b) => projectValue(b, sum) - projectValue(a, sum)).slice(0, 5)
    const topProject = Math.max(1, ...projects.map(p => projectValue(p, sum)))
    const sparkGroups: DayEntry[][] = tab === 'year'
      ? MONTHS.slice(0, last.getMonth() + 1).map((_, m) => days.filter(d => d.date.getMonth() === m))
      : tab === 'month' ? Array.from({ length: 10 }, (_, i) => days.slice(i * 3, i * 3 + 3))
      : weekDays.map(d => [d])
    const BLOCKS = '▁▂▃▄▅▆▇█'
    const spark = (p: string, color: string) => {
      const vals = sparkGroups.map(g => g.reduce((t, { day }) => t + (day ? (isByTokens ? day.projectTokens?.[p] ?? 0 : day.projects[p] ?? 0) : 0), 0))
      const top = Math.max(0, ...vals)
      // One Box a cell, so the glyphs line up whatever their width in the desktop's font.
      return (
        <Box flexDirection="row" width={vals.length} flexShrink={0}>
          {vals.map((v, i) => (
            <Box key={`spk-${p}-${i}`} width={1} height={1} overflow="hidden">
              <Text color={v > 0 ? color : '#3a3a55'}>{v > 0 && top > 0 ? BLOCKS[Math.min(7, Math.max(0, Math.ceil((v / top) * 8) - 1))] : ' '}</Text>
            </Box>
          ))}
        </Box>
      )
    }
    const showSpark = width >= 70
    const showDelta = width >= 56 && (prev.tasks > 0 || prev.tokens > 0)
    const sparkW = sparkGroups.length
    const fixedParts = [1, 14, ...(showSpark ? [sparkW] : []), ...(showDelta ? [6] : []), 12]
    const trackW = Math.max(6, width - fixedParts.reduce((a, b) => a + b, 0) - fixedParts.length)
    const projectRows = projects.map((p, i) => {
      const color = REPORT_PROJECT_COLORS[i % REPORT_PROJECT_COLORS.length]!
      const cur = projectValue(p, sum)
      const before = projectValue(p, prev)
      const filledW = Math.max(1, Math.round((cur / topProject) * trackW))
      const change = before <= 0 ? <Text color={GOOD}>new</Text> : delta(cur, before, true)
      return (
        <Box key={`rep-p-${p}`} flexDirection="row" gap={1}>
          <Text color={color}>●</Text>
          <Box width={14} flexShrink={0}><Text bold wrap="truncate">{baseName(p)}</Text></Box>
          <Box width={trackW} flexShrink={0} flexDirection="row">
            <Box width={filledW} height={1} backgroundColor={color}><Text> </Text></Box>
            {trackW - filledW > 0 && <Box width={trackW - filledW} height={1} backgroundColor={TRACK}><Text> </Text></Box>}
          </Box>
          {showSpark && spark(p, color)}
          {showDelta && <Box width={6} flexShrink={0} justifyContent="flex-end">{change ?? <Text> </Text>}</Box>}
          <Box flexGrow={1} justifyContent="flex-end">
            <Text bold wrap="truncate">{isByTokens ? tokensText(cur, sum.guessedProjects.has(p)) : tasksText(cur)}</Text>
          </Box>
        </Box>
      )
    })
    const isAnyGuessed = models.some(([m]) => sum.guessed.has(m)) || projects.some(p => sum.guessedProjects.has(p))

    // ── the chart: AI time per day (7, or 30 for Month) or per month (Year), stacked by model ──
    type Bucket = { label: string; ms: number; byModel: Record<string, number>; isNow: boolean; isFuture: boolean }
    const addModels = (into: Record<string, number>, day: ReportDay | null) => {
      if (day) for (const [m, ms] of Object.entries(dayModelMs(day))) into[m] = (into[m] ?? 0) + ms
      return into
    }
    const buckets: Bucket[] = tab === 'year'
      ? MONTHS.map((name, m) => {
          const inMonth = days.filter(d => d.date.getMonth() === m)
          return {
            label: name, ms: inMonth.reduce((t, d) => t + (d.day?.aiMs ?? 0), 0),
            byModel: inMonth.reduce((acc, d) => addModels(acc, d.day), {} as Record<string, number>),
            isNow: offset === 0 && m === last.getMonth(), isFuture: m > last.getMonth(),
          }
        })
      : (tab === 'today' ? weekDays : days).map((d, i, all) => ({
          label: tab === 'month' ? String(d.date.getDate()) : WEEKDAYS[d.date.getDay()]!,
          ms: d.day?.aiMs ?? 0, byModel: addModels({}, d.day),
          // The chosen day on Today; the current day elsewhere, while looking at the current period.
          isNow: i === all.length - 1 && (tab === 'today' || offset === 0), isFuture: false,
        }))
    const stackTotals: Record<string, number> = {}
    for (const b of buckets) for (const [m, ms] of Object.entries(b.byModel)) stackTotals[m] = (stackTotals[m] ?? 0) + ms
    const stack = Object.entries(stackTotals).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([m]) => m) // bottom first
    const CHART_ROWS = 6
    const colW = Math.max(1, Math.min(tab === 'month' ? 2 : tab === 'year' ? 6 : 8, Math.floor((width + 1) / buckets.length) - 1))
    const peak = Math.max(1, ...buckets.map(b => b.ms))
    const shown = buckets.filter(b => !b.isFuture)
    const avg = shown.length ? shown.reduce((t, b) => t + b.ms, 0) / shown.length : 0
    const avgCells = Math.round((avg / peak) * CHART_ROWS)
    const avgRow = avgCells > 0 ? CHART_ROWS + 1 - avgCells : -1 // row 0 holds the labels above the bars
    const peakIdx = buckets.reduce((a, b, i) => (b.ms > (buckets[a]?.ms ?? 0) ? i : a), 0)
    const column = (b: Bucket, ci: number) => {
      const filled = b.isFuture || b.ms <= 0 ? 0 : Math.max(1, Math.round((b.ms / peak) * CHART_ROWS))
      const top = CHART_ROWS + 1 - filled
      const long = hoursShort(b.ms)
      const text = long.length <= colW ? long : compactTime(b.ms)
      const label = tab !== 'month' && filled > 0 && (ci === peakIdx || b.isNow) && text.length <= colW ? text : null
      const cells: RenderElement[] = []
      for (let r = 0; r < top; r++) {
        if (label && r === top - 1) cells.push(<Box key={`c${ci}-l`} width={colW} height={1} overflow="hidden"><Text bold color={b.isNow ? REPORT_GOLD : undefined} wrap="truncate">{label}</Text></Box>)
        else if (filled === 0 && r === CHART_ROWS && !b.isFuture) cells.push(line(`c${ci}-base`, colW, '▁', '#3a3a55'))
        else if (r === avgRow) cells.push(line(`c${ci}-avg`, colW, '╌', '#55556a'))
        else cells.push(blank(`c${ci}-${r}`, colW))
      }
      const parts = stack.filter(m => (b.byModel[m] ?? 0) > 0)
      const heights = spreadCells(parts.map(m => b.byModel[m]!), filled)
      if (filled > 0 && parts.length === 0) {
        cells.push(<Box key={`c${ci}-all`} width={colW} height={filled} backgroundColor="#6a6ae4"><Text> </Text></Box>)
      }
      for (let i = parts.length - 1; i >= 0; i--) {
        if (heights[i]! > 0) cells.push(<Box key={`c${ci}-m${i}`} width={colW} height={heights[i]!} backgroundColor={colorOf(parts[i]!)}><Text> </Text></Box>)
      }
      return <Box key={`rep-col-${ci}`} flexDirection="column" width={colW} flexShrink={0}>{cells}</Box>
    }
    const chartTitle = tab === 'year' ? `${last.getFullYear()} BY MONTH · BY MODEL`
      : `${offset === 0 ? 'LAST ' : ''}${tab === 'month' ? '30' : '7'} DAYS · BY MODEL`

    // ── when you work: the period's AI time by hour of the day ──
    const hourTop = Math.max(0, ...sum.hours)
    const hourW = Math.max(1, Math.min(3, Math.floor((width - 23) / 24)))
    const AXIS_HOURS = [0, 6, 12, 18, 23]
    // The busiest four hours in a row, trimmed to the hours in it that had work.
    const busy = (() => {
      const four = (from: number) => [0, 1, 2, 3].reduce((t, k) => t + (sum.hours[from + k] ?? 0), 0)
      let best = 0
      for (let hr = 1; hr <= 20; hr++) if (four(hr) > four(best)) best = hr
      let from = best
      let to = best + 3
      while (from < to && !(sum.hours[from] ?? 0)) from += 1
      while (to > from && !(sum.hours[to] ?? 0)) to -= 1
      return { from, to: to + 1 }
    })()
    const activeHours = sum.hours.filter(v => v > 0).length
    const firstBusy = sum.hours.findIndex(v => v >= hourTop * 0.1)

    // ── the year's heatmap: one cell a day, weeks across ──
    const heatmap = tab === 'year' ? (() => {
      const jan1 = days[0]!.date
      const lead = jan1.getDay() // the rows run Sunday to Saturday
      const yearDays = Math.round((new Date(jan1.getFullYear(), 11, 31, 12).getTime() - jan1.getTime()) / 86_400_000) + 1
      const weeks = Math.ceil((lead + yearDays) / 7)
      const fit = Math.max(1, width - 4)
      const lastWeek = Math.floor((lead + days.length - 1) / 7)
      const startWeek = Math.max(0, Math.min(weeks - fit, lastWeek + 1 - fit))
      const endWeek = Math.min(weeks, startWeek + fit)
      const top = Math.max(0, ...days.map(d => d.day?.aiMs ?? 0))
      // Month names: a spacer, then the name, each at the week its first day falls in.
      const monthCells: RenderElement[] = []
      let free = 0
      for (let m = 0; m < 12; m++) {
        const idx = Math.round((new Date(jan1.getFullYear(), m, 1, 12).getTime() - jan1.getTime()) / 86_400_000)
        const col = Math.floor((lead + idx) / 7) - startWeek
        if (col >= free && col + 3 <= endWeek - startWeek) {
          if (col > free) monthCells.push(<Box key={`hm-gap-${m}`} width={col - free} height={1}><Text> </Text></Box>)
          monthCells.push(<Box key={`hm-m-${m}`} width={4} height={1} overflow="hidden"><Text dimColor>{MONTHS[m]}</Text></Box>)
          free = col + 4
        }
      }
      // Each week a Box one cell wide, its days a small square each, so the columns line up whatever the font.
      const weekCols = Array.from({ length: endWeek - startWeek }, (_, k) => {
        const w = startWeek + k
        return (
          <Box key={`hm-w-${w}`} flexDirection="column" width={1} flexShrink={0}>
            {Array.from({ length: 7 }, (_, r) => {
              const idx = w * 7 + r - lead
              const isDay = idx >= 0 && idx < days.length
              return (
                <Box key={`hm-${w}-${r}`} width={1} height={1} overflow="hidden">
                  <Text color={isDay ? shade(days[idx]!.day?.aiMs ?? 0, top) : undefined}>{isDay ? '▪' : ' '}</Text>
                </Box>
              )
            })}
          </Box>
        )
      })
      return (
        <Box flexDirection="column" marginTop={1}>
          <Box flexDirection="row"><Box width={4} flexShrink={0}><Text> </Text></Box>{monthCells}</Box>
          <Box flexDirection="row">
            <Box flexDirection="column" width={4} flexShrink={0}>
              {['', 'Mon', '', 'Wed', '', 'Fri', ''].map((name, r) => <Box key={`hm-day-${r}`} height={1}><Text dimColor>{name || ' '}</Text></Box>)}
            </Box>
            {weekCols}
          </Box>
        </Box>
      )
    })() : null
    const activeDays = days.filter(d => d.day?.tasks).length

    const isEmpty = sum.tasks === 0 && sum.usd === 0
    // ── the desktop's drawing: the whole report as one SVG, sized and colored as the design ──
    const svg = Svg ? (() => {
      const W = Math.max(360, Math.min(1000, Math.round(width * 10.4)))
      const MONO = `'Cascadia Mono', Consolas, 'DejaVu Sans Mono', monospace`
      const C = { text: '#e6e6e6', dim: '#8a8a8a', faint: '#3a3a3a', track: '#2b2b2b', green: '#4ec164', red: '#f0625a', violet: '#6a6ae4' }
      const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      const n1 = (v: number) => +v.toFixed(1)
      const charW = (size: number) => size * 0.6 // the monospaced face's advance
      const clip = (v: string, px: number, size: number) => {
        const fits = Math.floor(px / charW(size))
        return v.length <= fits ? v : `${v.slice(0, Math.max(1, fits - 1))}…`
      }
      type Run = { text: string; fill?: string; bold?: boolean }
      type TextOpts = { size?: number; anchor?: 'start' | 'middle' | 'end'; fill?: string; bold?: boolean }
      const text = (x: number, y: number, runs: Run[] | string, o: TextOpts = {}) => {
        const list = typeof runs === 'string' ? [{ text: runs }] : runs
        const spans = list.filter(run => run.text).map(run =>
          `<tspan${run.fill ? ` fill="${run.fill}"` : ''}${run.bold ? ' font-weight="700"' : ''}>${esc(run.text)}</tspan>`).join('')
        return `<text x="${n1(x)}" y="${n1(y)}" font-size="${o.size ?? 14}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''} fill="${o.fill ?? C.text}"${o.bold ? ' font-weight="700"' : ''}>${spans}</text>`
      }
      const rect = (x: number, y: number, w: number, hgt: number, fill: string, rx = 0) =>
        `<rect x="${n1(x)}" y="${n1(y)}" width="${n1(Math.max(0, w))}" height="${n1(Math.max(0, hgt))}"${rx ? ` rx="${rx}"` : ''} fill="${fill}"/>`
      const card = (x: number, y: number, w: number, hgt: number, rx: number) =>
        `<rect x="${n1(x + 0.5)}" y="${n1(y + 0.5)}" width="${n1(w - 1)}" height="${n1(hgt - 1)}" rx="${rx}" fill="none" stroke="${C.faint}"/>`
      const dot = (y: number, fill: string) => `<circle cx="5" cy="${n1(y - 5)}" r="4" fill="${fill}"/>`
      const arrow = (pct: number) => `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`
      const out: string[] = []
      let y = 0
      const head = (label: string, right?: string) => {
        y += 34
        out.push(text(0, y, label, { fill: C.dim, bold: true }))
        const x0 = label.length * charW(14) + 10
        const x1 = right ? W - right.length * charW(12) - 10 : W
        out.push(rect(x0, y - 5, x1 - x0, 1, C.faint))
        if (right) out.push(text(W, y, right, { size: 12, anchor: 'end', fill: C.dim }))
        y += 6
      }

      // Title, its date, the rule fading out.
      y += 18
      out.push(`<text x="0" y="${y}" font-size="16" font-weight="700" fill="url(#rep-title)">${esc(title)}</text>`)
      out.push(text(W, y, dateLabel, { anchor: 'end', fill: C.dim }))
      y += 8
      out.push(rect(0, y, W, 2, 'url(#rep-rule)'))

      if (isEmpty) {
        y += 34
        out.push(text(0, y, tab === 'today'
          ? offset === 0 ? 'Nothing finished yet today. Your first finished task shows up here.' : 'Nothing recorded on this day.'
          : 'Nothing recorded for this stretch. OneLiner counts from the day it was installed.', { fill: C.dim }))
      } else {
        // Tiles: AI time large, the other four two by two.
        y += 14
        const isWideSvg = W >= 600
        const gap = 8
        const tileH = 60
        const heroW = isWideSvg ? Math.round(W * 0.42) : W
        const heroH = isWideSvg ? tileH * 2 + gap : 100
        out.push(card(0, y, heroW, heroH, 10))
        out.push(text(14, y + 26, 'AI TIME', { fill: C.dim, bold: true }))
        out.push(text(14, y + (isWideSvg ? 72 : 62), hoursShort(sum.aiMs), { size: 34, bold: true, fill: REPORT_GOLD }))
        const timePct = prev.aiMs > 0 ? Math.round(((sum.aiMs - prev.aiMs) / prev.aiMs) * 100) : 0
        out.push(text(14, y + (isWideSvg ? 104 : 88), timePct
          ? [{ text: arrow(timePct), fill: timePct > 0 ? C.green : C.red }, { text: ` ${vsLabel} (${hoursShort(prev.aiMs)})`, fill: C.dim }]
          : [{ text: 'Claude working', fill: C.dim }]))
        const gx = isWideSvg ? heroW + gap : 0
        const gy = isWideSvg ? y : y + heroH + gap
        const cw = (W - gx - gap) / 2
        const pricePct = prev.usd > 0 ? Math.round(((sum.usd - prev.usd) / prev.usd) * 100) : 0
        const tiles: [string, Run[]][] = [
          ['SAVED BY CACHE', cacheSaved >= 0.01 ? [{ text: `~${usdShort(cacheSaved)}`, fill: C.green, bold: true }] : [{ text: 'nothing yet', fill: C.dim }]],
          ['SESSIONS', [{ text: String(sum.sessions.size), fill: C.violet, bold: true }, { text: ` · ${tasksText(sum.tasks)}`, fill: C.dim }]],
          ['API PRICE', [{ text: usdShort(sum.usd), bold: true }, ...(pricePct ? [{ text: `  ${arrow(pricePct)}`, fill: pricePct > 0 ? C.red : C.green }] : [])]],
          ['TOKENS', [{ text: tokensShort(sum.tokens), bold: true }, { text: hit !== null && promptTokens > 0 ? ` · ${hit}% cached` : '', fill: C.dim }]],
        ]
        tiles.forEach(([label, runs], i) => {
          const tx = gx + (i % 2) * (cw + gap)
          const ty = gy + Math.floor(i / 2) * (tileH + gap)
          out.push(card(tx, ty, cw, tileH, 8))
          out.push(text(tx + 12, ty + 23, clip(label, cw - 24, 14), { fill: C.dim, bold: true }))
          out.push(text(tx + 12, ty + 45, runs))
        })
        y = Math.max(y + heroH, gy + 2 * tileH + gap)

        // Busiest day, longest task, streak.
        if (facts.length > 0) {
          y += 30
          out.push(text(0, y, facts.flatMap(([before, value, after], i): Run[] => [
            { text: i > 0 ? ' · ' : '', fill: C.dim }, { text: before }, { text: value, bold: true }, { text: after },
          ])))
        }

        if (highlights.length > 0) {
          head('HIGHLIGHTS')
          for (const hl of highlights) {
            y += 4
            out.push(rect(0, y, 2, 19, REPORT_GOLD))
            out.push(text(12, y + 15, [{ text: `${hl.icon} ` }, { text: hl.parts[0] }, { text: hl.parts[1], bold: true }, { text: hl.parts[2] }]))
            y += 21
          }
        }

        if (models.length > 0) {
          head('WHO DID THE WORK', isByTokens ? 'by tokens' : 'by tasks')
          y += 4
          let x = 0
          let bar = `<clipPath id="rep-share"><rect x="0" y="${y}" width="${W}" height="10" rx="3"/></clipPath><g clip-path="url(#rep-share)">`
          for (const [m, v] of models) {
            const w = modelTotal > 0 ? (modelValue(v) / modelTotal) * W : 0
            bar += rect(x, y, w, 10, colorOf(m))
            x += w
          }
          if (x < W) bar += rect(x, y, W - x, 10, C.track)
          out.push(`${bar}</g>`)
          y += 12
          const totalText = (m: string, v: { tasks: number; tokens: number; usd: number }) =>
            `${isByTokens ? tokensText(v.tokens, sum.guessed.has(m)) : tasksText(v.tasks)} · ${usdShort(v.usd)}`
          const totalW = Math.max(...models.map(([m, v]) => totalText(m, v).length)) * charW(14) + 24
          for (const [m, v] of models) {
            y += 23
            const pct = modelTotal > 0 ? Math.round((modelValue(v) / modelTotal) * 100) : 0
            out.push(dot(y, colorOf(m)))
            out.push(text(18, y, clip(shortModel(m), 124, 14), { bold: true }))
            if (W >= 560 && v.tasks > 0) out.push(text(150, y, `${usdShort(v.usd / v.tasks)} / task`, { size: 12, fill: C.dim }))
            out.push(text(W - totalW, y, pct === 0 && modelValue(v) > 0 ? '<1%' : `${pct}%`, { anchor: 'end', fill: C.dim }))
            out.push(text(W, y, totalText(m, v), { anchor: 'end', bold: true }))
          }
        }

        if (projects.length > 0) {
          head('WHERE IT WENT')
          const rightText = (p: string) => (isByTokens ? tokensText(projectValue(p, sum), sum.guessedProjects.has(p)) : tasksText(projectValue(p, sum)))
          const rightW = Math.max(...projects.map(p => rightText(p).length)) * charW(14) + 14
          const deltaW = showDelta ? 58 : 0
          const sparkW = sparkGroups.length * 8
          const trackX = 150
          const trackEnd = W - rightW - deltaW - sparkW - 22
          projects.forEach((p, i) => {
            y += 24
            const color = REPORT_PROJECT_COLORS[i % REPORT_PROJECT_COLORS.length]!
            const cur = projectValue(p, sum)
            const before = projectValue(p, prev)
            out.push(dot(y, color))
            out.push(text(18, y, clip(baseName(p), trackX - 28, 14), { bold: true }))
            const tw = trackEnd - trackX
            out.push(rect(trackX, y - 9, tw, 8, C.track, 2))
            out.push(rect(trackX, y - 9, Math.max(4, (cur / topProject) * tw), 8, color, 2))
            const vals = sparkGroups.map(g => g.reduce((t, { day }) => t + (day ? (isByTokens ? day.projectTokens?.[p] ?? 0 : day.projects[p] ?? 0) : 0), 0))
            const top = Math.max(0, ...vals)
            vals.forEach((v, k) => {
              const bh = v > 0 && top > 0 ? Math.max(2, (v / top) * 15) : 1
              out.push(rect(trackEnd + 12 + k * 8, y - bh, 6, bh, v > 0 ? color : C.faint))
            })
            if (showDelta) {
              const pct = before > 0 ? Math.round(((cur - before) / before) * 100) : 0
              out.push(text(W - rightW, y, before <= 0 ? 'new' : pct ? arrow(pct) : '', { size: 12, anchor: 'end', fill: before <= 0 || pct > 0 ? C.green : C.red }))
            }
            out.push(text(W, y, rightText(p), { anchor: 'end', bold: true }))
          })
        }
        if (isByTokens && isAnyGuessed) {
          y += 22
          out.push(text(0, y, "~ estimated: before v1.0.10 a day's tokens were kept as one total, split here by its tasks.", { size: 12, fill: C.dim }))
        }
      }

      // The year's heatmap: a square a day, weeks across.
      if (tab === 'year') {
        head('EVERY DAY')
        const jan1 = days[0]!.date
        const lead = jan1.getDay()
        const yearDays = Math.round((new Date(jan1.getFullYear(), 11, 31, 12).getTime() - jan1.getTime()) / 86_400_000) + 1
        const weeks = Math.ceil((lead + yearDays) / 7)
        const labelW = 38
        const step = Math.max(5, Math.min(14, Math.floor((W - labelW) / weeks)))
        const cell = step - 3
        const top = Math.max(0, ...days.map(d => d.day?.aiMs ?? 0))
        y += 16
        let freeX = 0
        for (let m = 0; m < 12; m++) {
          const idx = Math.round((new Date(jan1.getFullYear(), m, 1, 12).getTime() - jan1.getTime()) / 86_400_000)
          const x = labelW + Math.floor((lead + idx) / 7) * step
          if (x >= freeX) { out.push(text(x, y, MONTHS[m]!, { size: 12, fill: C.dim })); freeX = x + 3 * charW(12) + 6 }
        }
        y += 8
        ;['', 'Mon', '', 'Wed', '', 'Fri', ''].forEach((name, r) => { if (name) out.push(text(0, y + r * step + cell - 1, name, { size: 11, fill: C.dim })) })
        for (let w = 0; w < weeks; w++) {
          for (let r = 0; r < 7; r++) {
            const idx = w * 7 + r - lead
            if (idx < 0 || idx >= days.length) continue
            out.push(rect(labelW + w * step, y + r * step, cell, cell, shade(days[idx]!.day?.aiMs ?? 0, top), 2))
          }
        }
        y += 7 * step - 3
      }

      // The chart, stacked by model, with the average dashed across.
      head(chartTitle, avg > 0 ? `- - avg ${hoursShort(avg)}` : undefined)
      const chartH = 130
      y += 24
      const count = buckets.length
      const gapC = count > 12 ? 3 : 8
      const colPx = (W - gapC * (count - 1)) / count
      const base = y + chartH
      // The average first, so the bars and their values draw over it.
      if (avg > 0) {
        const ay = n1(base - (avg / peak) * chartH)
        out.push(`<line x1="0" x2="${W}" y1="${ay}" y2="${ay}" stroke="#777" stroke-width="1" stroke-dasharray="4 3"/>`)
      }
      buckets.forEach((b, ci) => {
        const x = ci * (colPx + gapC)
        if (b.isFuture) return
        const tall = b.ms > 0 ? Math.max(3, (b.ms / peak) * chartH) : 0
        if (tall === 0) { out.push(rect(x, base - 2, colPx, 2, C.faint)); return }
        const parts = stack.filter(m => (b.byModel[m] ?? 0) > 0)
        const assigned = parts.reduce((t, m) => t + b.byModel[m]!, 0)
        if (parts.length === 0) out.push(rect(x, base - tall, colPx, tall, C.violet))
        let yy = base
        for (const m of parts) {
          const part = (b.byModel[m]! / assigned) * tall
          out.push(rect(x, yy - part, colPx, part, colorOf(m)))
          yy -= part
        }
        if (b.isNow) out.push(`<rect x="${n1(x - 2)}" y="${n1(base - tall - 2)}" width="${n1(colPx + 4)}" height="${n1(tall + 2)}" rx="3" fill="none" stroke="${REPORT_GOLD}" stroke-width="1.5"/>`)
        if (tab !== 'month' && (ci === peakIdx || b.isNow)) {
          out.push(text(x + colPx / 2, base - tall - 8, hoursShort(b.ms), { size: 12, anchor: 'middle', bold: true, fill: b.isNow ? REPORT_GOLD : C.text }))
        }
      })
      y = base + 17
      buckets.forEach((b, ci) => {
        if (tab === 'month' && ci % 5 !== 4 && ci !== count - 1) return
        out.push(text(ci * (colPx + gapC) + colPx / 2, y, b.label, { size: 12, anchor: 'middle', bold: b.isNow, fill: b.isNow ? REPORT_GOLD : C.dim }))
      })
      if (tab === 'year') {
        y += 16
        buckets.forEach((b, ci) => {
          if (b.ms > 0 && !b.isFuture) out.push(text(ci * (colPx + gapC) + colPx / 2, y, b.ms >= 3_600_000 ? `${Math.round(b.ms / 3_600_000)}h` : compactTime(b.ms), { size: 11, anchor: 'middle', fill: C.dim }))
        })
        y += 28
        out.push(text(0, y, [
          { text: `${activeDays} active day${activeDays === 1 ? '' : 's'}`, bold: true },
          { text: ` · ${hoursShort(sum.aiMs)} AI time · ${usdShort(sum.usd)} at API rates`, fill: C.dim },
        ]))
        const moreX = W - 4 * charW(12)
        out.push(text(W, y, 'more', { size: 12, anchor: 'end', fill: C.dim }))
        SHADES.forEach((c, i) => out.push(rect(moreX - 6 - (SHADES.length - i) * 14, y - 10, 11, 11, c, 2)))
        out.push(text(moreX - 12 - SHADES.length * 14, y, 'less', { size: 12, anchor: 'end', fill: C.dim }))
      }

      // When you work: the hours of the day.
      if (sum.hasHours && hourTop > 0) {
        head('WHEN YOU WORK')
        y += 4
        const cellPx = (W - 3 * 23) / 24
        sum.hours.forEach((v, hr) => out.push(rect(hr * (cellPx + 3), y, cellPx, 14, shade(v, hourTop), 2)))
        y += 30
        for (const hr of AXIS_HOURS) {
          out.push(text(hr === 23 ? W : hr * (cellPx + 3), y, String(hr).padStart(2, '0'), { size: 12, fill: C.dim, anchor: hr === 23 ? 'end' : 'start' }))
        }
        y += 24
        out.push(text(0, y, [
          { text: 'Most work ', fill: C.dim }, { text: `${hourLabel(busy.from)} - ${hourLabel(busy.to % 24)}`, bold: true },
          { text: activeHours >= 4 && firstBusy > 0 && firstBusy < busy.from ? ` · quietest before ${hourLabel(firstBusy)}` : '', fill: C.dim },
        ]))
      }

      // The footer.
      y += 18
      out.push(rect(0, y, W, 1, C.faint))
      y += 22
      out.push(text(W, y, `API price = same work at API rates · v${VERSION} © deadraw`, { size: 12, anchor: 'end', fill: '#5a5a5a' }))
      y += 8
      const H = Math.ceil(y)
      return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${MONO}">`
        + `<defs><linearGradient id="rep-title" x1="0" x2="1"><stop offset="0" stop-color="${GRAD_FROM}"/><stop offset="1" stop-color="${GRAD_TO}"/></linearGradient>`
        + `<linearGradient id="rep-rule" x1="0" x2="1"><stop offset="0" stop-color="${GRAD_FROM}"/><stop offset="0.4" stop-color="${GRAD_TO}"/><stop offset="0.8" stop-color="${GRAD_TO}" stop-opacity="0"/></linearGradient></defs>`
        + `${out.join('')}</svg>`
    })() : null
    if (Svg && svg) {
      return (
        <Box flexDirection="column" width={width}>
          {/* Step spacing ("sm"), so the rows a narrow pane wraps the buttons onto keep a gap between them too. */}
          <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap" gap="sm">
            <Box flexDirection="row" gap="sm" flexWrap="wrap">{tabs}</Box>
            <Box flexDirection="row" gap="sm" flexWrap="wrap">
              <Box flexDirection="row" gap="sm">{byButtons}</Box>
              <Box flexDirection="row" gap="sm">{stepButtons}</Box>
            </Box>
          </Box>
          <Box marginTop={1}>
            <Svg source={svg} alt={`${title}, ${dateLabel}: ${hoursShort(sum.aiMs)} of AI time, ${tasksText(sum.tasks)}, ${usdShort(sum.usd)} at API rates.`} />
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" width={width}>
        <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap">
          <Box flexDirection="row" gap={1} flexWrap="wrap">{tabs}</Box>
          <Box flexDirection="row" gap={1}>{stepButtons}</Box>
        </Box>
        <Box flexDirection="row" justifyContent="space-between" marginTop={1}>
          {gradientText(title)}
          <Text dimColor>{dateLabel}</Text>
        </Box>
        <Box flexDirection="row">
          {gradientLine('title-grad', Math.min(width, title.length + 4))}
          {line('title-rest', null, '─')}
        </Box>
        {isEmpty ? (
          <Box marginTop={1}><Text dimColor>{tab === 'today'
            ? offset === 0 ? 'Nothing finished yet today. Your first finished task shows up here.' : 'Nothing recorded on this day.'
            : 'Nothing recorded for this stretch. OneLiner counts from the day it was installed.'}</Text></Box>
        ) : (
          <Box flexDirection="column">
            {tilesBlock}
            {facts.length > 0 && (
              <Box marginTop={1}>
                <Text wrap="wrap">{facts.flatMap(([before, value, after], i) => [
                  i > 0 ? <Text dimColor>{' · '}</Text> : '', before, <Text bold>{value}</Text>, after,
                ])}</Text>
              </Box>
            )}
            {highlights.length > 0 && heading('HIGHLIGHTS')}
            {highlights.map((hl, i) => (
              <Box key={`rep-hl-${i}`} flexDirection="row" gap={1}>
                <Text color={REPORT_GOLD}>│</Text>
                <Text>{hl.icon}</Text>
                <Text wrap="truncate">{hl.parts[0]}<Text bold>{hl.parts[1]}</Text>{hl.parts[2]}</Text>
              </Box>
            ))}
            {models.length > 0 && heading('WHO DID THE WORK', byButtons)}
            {models.length > 0 && shareBar}
            {modelRows}
            {projects.length > 0 && heading('WHERE IT WENT')}
            {projectRows}
            {isByTokens && isAnyGuessed && (
              <Text dimColor>~ estimated: before v1.0.10 a day's tokens were kept as one total, split here by its tasks.</Text>
            )}
          </Box>
        )}
        {heatmap && heading('EVERY DAY')}
        {heatmap}
        {heading(chartTitle, avg > 0 ? <Text dimColor>{`avg ${hoursShort(avg)}`}</Text> : null)}
        <Box flexDirection="row" gap={1} marginTop={1}>{buckets.map(column)}</Box>
        {tab !== 'month' && (
          <Box flexDirection="row" gap={1}>
            {buckets.map((b, ci) => (
              <Box key={`rep-label-${ci}`} width={colW} overflow="hidden">
                <Text bold={b.isNow} color={b.isNow ? REPORT_GOLD : undefined} dimColor={!b.isNow} wrap="truncate">{b.label}</Text>
              </Box>
            ))}
          </Box>
        )}
        {tab === 'year' && (
          <Box flexDirection="row" gap={1}>
            {buckets.map((b, ci) => (
              <Box key={`rep-value-${ci}`} width={colW} overflow="hidden">
                <Text dimColor wrap="truncate">{b.ms > 0 && !b.isFuture ? (b.ms >= 3_600_000 ? `${Math.round(b.ms / 3_600_000)}h` : compactTime(b.ms)) : ' '}</Text>
              </Box>
            ))}
          </Box>
        )}
        {tab === 'year' && (
          <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap" marginTop={1}>
            <Text wrap="truncate">
              <Text bold>{`${activeDays} active day${activeDays === 1 ? '' : 's'}`}</Text>
              <Text dimColor>{` · ${hoursShort(sum.aiMs)} AI time · ${usdShort(sum.usd)} at API rates`}</Text>
            </Text>
            <Box flexDirection="row">
              <Text dimColor>less </Text>
              {SHADES.map(c => <Box key={`hm-key-${c}`} width={1} height={1} overflow="hidden"><Text color={c}>▪</Text></Box>)}
              <Text dimColor> more</Text>
            </Box>
          </Box>
        )}
        {sum.hasHours && hourTop > 0 && heading('WHEN YOU WORK')}
        {sum.hasHours && hourTop > 0 && (
          <Box flexDirection="column">
            <Box flexDirection="row" gap={1} marginTop={1}>
              {sum.hours.map((v, hr) => <Box key={`rep-hour-${hr}`} width={hourW} height={1} backgroundColor={shade(v, hourTop)}><Text> </Text></Box>)}
            </Box>
            <Box flexDirection="row" gap={1}>
              {sum.hours.map((_, hr) => (
                <Box key={`rep-axis-${hr}`} width={hourW} overflow="visible">
                  <Text dimColor>{AXIS_HOURS.includes(hr) ? String(hr).padStart(2, '0') : ' '}</Text>
                </Box>
              ))}
            </Box>
            <Text wrap="truncate">
              <Text dimColor>Most work </Text>
              <Text bold>{`${hourLabel(busy.from)} - ${hourLabel(busy.to % 24)}`}</Text>
              {activeHours >= 4 && firstBusy > 0 && firstBusy < busy.from ? <Text dimColor>{` · quietest before ${hourLabel(firstBusy)}`}</Text> : ''}
            </Text>
          </Box>
        )}
        <Box marginTop={1}>{line('foot-rule', null, '─')}</Box>
        <Box flexDirection="row" justifyContent="flex-end">
          <Text dimColor wrap="truncate">API price = same work at API rates · <Text color={CREDIT_COLOR}>{`v${VERSION} © deadraw`}</Text></Text>
        </Box>
      </Box>
    )
  })

  // ── the upgrade pane ──────────────────────────────────────────
  on('ui.render', { component: 'Pane', requestId: UPGRADE_PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Text, Button } = elements
    // A typed answer needs a text field; a surface without one offers the options and Skip alone.
    const Input = 'Input' in elements ? elements.Input : null
    const u = await read($, upgrade)
    const steps = ['Your prompt', 'Questions', 'Rewrite', 'Review'] as const
    const current = u.stage === 'reading' ? 1 : u.stage === 'questions' ? 1 : u.stage === 'rewriting' ? 2 : u.stage === 'review' ? 3 : 0
    const heading = (text: string, right?: string) => (
      <Box flexDirection="row" justifyContent="space-between" marginTop={1}>
        <Text dimColor bold>{text}</Text>
        {right ? <Text dimColor>{right}</Text> : null}
      </Box>
    )
    const card = (title: string, text: string, isGold = false) => (
      <Box flexDirection="column" borderStyle="round" borderColor={isGold ? UPGRADE_GOLD : undefined} borderDimColor={!isGold} paddingX={1}>
        <Text dimColor bold>{title}</Text>
        <Text wrap="wrap">{text}</Text>
      </Box>
    )
    const tracker = (
      <Box flexDirection="row" gap={2}>
        {steps.map((name, i) => (
          <Text color={i < current ? 'success' : i === current ? UPGRADE_GOLD : undefined} dimColor={i > current} bold={i === current}>
            {`${i < current ? '✓' : i === current ? '●' : '○'} ${name}`}
          </Text>
        ))}
      </Box>
    )
    const cancel = <Button key="up-cancel" role="dismiss" label="Cancel" onPress={() => void closeUpgrade($)} />
    if (u.stage === 'idle') {
      return <Box flexDirection="column"><Text dimColor>Type a prompt in the box, then press ⇡ on the strip.</Text>{cancel}</Box>
    }
    if (u.stage === 'error') {
      return (
        <Box flexDirection="column">
          <Text bold color={UPGRADE_GOLD}>PROMPT UPGRADE</Text>
          {tracker}
          <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1} marginTop={1}>
            <Text color="warning">{u.error ?? 'Something went wrong.'}</Text>
            <Text dimColor>Your prompt is safe: it is still in the prompt box.</Text>
          </Box>
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Button key="up-retry" variant="primary" label="Try again" onPress={() => void (u.questions.length ? rewriteUpgrade($, cwd) : startUpgrade($, cwd))} />
            {cancel}
          </Box>
        </Box>
      )
    }
    if (u.stage === 'review') {
      const before = wordCount(u.original)
      const after = wordCount(u.rewrite)
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold color={UPGRADE_GOLD}>PROMPT UPGRADE</Text>
            {u.via ? <Text dimColor>{u.via}</Text> : null}
          </Box>
          {tracker}
          <Text dimColor>{`${before} words → ${after} words · ${u.added.length} detail${u.added.length === 1 ? '' : 's'} added`}</Text>
          {/* The buttons above the cards: a long rewrite never pushes them out of view. */}
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Button key="up-use" variant="primary" label="Use it" onPress={() => void useUpgrade($)} />
            <Button key="up-again" label="Try again" onPress={() => void rewriteUpgrade($, cwd)} />
            {cancel}
          </Box>
          {u.added.length > 0 && heading('WHAT I ADDED')}
          {u.added.map((x, i) => <Box key={`up-added-${i}`} marginLeft={2}><Text wrap="wrap">{`+ ${x}`}</Text></Box>)}
          <Box marginTop={1}>{card('UPGRADE', u.rewrite, true)}</Box>
          {card('YOUR PROMPT', u.original)}
          <Text dimColor italic>Use it puts the upgrade in the prompt box: read it, change it, press Enter to send.</Text>
        </Box>
      )
    }
    // Reading, questions, rewriting.
    const answered = u.questions.filter(q => q.answer !== null).length
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color={UPGRADE_GOLD}>PROMPT UPGRADE</Text>
          <Text dimColor>{u.stage === 'questions' ? `${answered} of ${u.questions.length} answered` : u.via ?? ''}</Text>
        </Box>
        {tracker}
        <Box marginTop={1}>{card('YOUR PROMPT', u.original)}</Box>
        {u.stage === 'reading' && <Text dimColor italic>Reading your prompt and writing a few quick questions…</Text>}
        {u.stage === 'rewriting' && <Text dimColor italic>Writing the upgrade…</Text>}
        {u.stage === 'questions' && heading('A FEW QUICK QUESTIONS', 'pick one each, or skip')}
        {u.stage === 'questions' && u.questions.map((q, i) => (
          <Box key={`up-q-${i}`} flexDirection="column" marginTop={1}>
            <Box flexDirection="row" gap={1}>
              <Text color={q.answer !== null ? 'success' : UPGRADE_GOLD} bold>{q.answer !== null ? '✓' : String(i + 1)}</Text>
              <Box flexShrink={1}><Text bold wrap="wrap">{q.text}</Text></Box>
            </Box>
            <Box flexDirection="row" flexWrap="wrap" gap={1} marginLeft={2}>
              {q.options.map((o, j) => (
                <Button key={`up-q-${i}-o-${j}`} variant={q.answer === o ? 'primary' : undefined} label={o} onPress={() => void answerUpgrade($, cwd, i, o)} />
              ))}
              {Input && <Button key={`up-q-${i}-other`} label="Other (type it)" onPress={() => void update($, upgrade, (cur): UpgradeState => ({
                ...cur, questions: cur.questions.map((x, k) => (k === i ? { ...x, isTyping: true } : x)),
              }))} />}
              <Button key={`up-q-${i}-skip`} plain label={q.answer === '' ? 'Skipped' : 'Skip'} onPress={() => void answerUpgrade($, cwd, i, '')} />
            </Box>
            {q.isTyping && Input && (
              <Box marginLeft={2}>
                <Input key={`up-q-${i}-input`} placeholder="Your answer, then Enter" autoFocus submitLabel="answer"
                  onSubmit={(value: string) => void answerUpgrade($, cwd, i, value.trim())} />
              </Box>
            )}
            {q.answer && !q.options.includes(q.answer) && <Box marginLeft={2}><Text dimColor>{`→ ${q.answer}`}</Text></Box>}
          </Box>
        ))}
        <Box flexDirection="row" gap={1} marginTop={1}>
          {u.stage === 'questions' && <Button key="up-now" variant="primary" label="Skip the rest, upgrade now" onPress={() => void rewriteUpgrade($, cwd)} />}
          {cancel}
        </Box>
      </Box>
    )
  })

  // ── the diff pane ─────────────────────────────────────────────

  on('ui.render', { component: 'Pane', requestId: DIFF_PANE }, async ($, e) => {
    const { Box, Text, Button, Code } = $.ui.resolve(e)
    const v = await read($, diffView)
    if (!v) return <Text dimColor>No diff open.</Text>
    const path = v.paths[v.index] ?? ''
    const count = v.paths.length
    const go = (i: number) => void openDiff($, v.paths, (i + count) % count)
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text bold>{path}</Text>
          {count > 1 && <Text dimColor>{`${v.index + 1} of ${count}`}</Text>}
        </Box>
        {v.text ? <Code source={v.text} format="diff" path={path} /> : null}
        {v.note && <Text dimColor italic>{v.note}</Text>}
        <Box flexDirection="row" gap={1} marginTop={1}>
          {count > 1 && <Button key="diff-prev" label="‹ Previous" onPress={() => go(v.index - 1)} />}
          {count > 1 && <Button key="diff-next" label="Next ›" onPress={() => go(v.index + 1)} />}
          <Button key="diff-close" role="dismiss" label="Close" onPress={() => void $.ui.close({ id: DIFF_PANE })} />
        </Box>
      </Box>
    )
  })
}
