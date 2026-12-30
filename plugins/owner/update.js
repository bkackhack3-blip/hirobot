import { spawn } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const UPSTREAM_URL = 'https://github.com/HirooSy/HIROBOT.git'
const UPSTREAM_BRANCH = 'main'
const MANIFEST = path.join(ROOT, 'upstream.json')
const STATE_DIR = path.join(ROOT, 'data', 'update')
const WORK_DIR = path.join(ROOT, 'data', 'tmp', 'upstream-src')
const JOURNAL = path.join(STATE_DIR, 'last.json')
const LOCK = path.join(STATE_DIR, 'running.lock')
const MAX_CHANGES_WITHOUT_FORCE = 120
const LIST_LIMIT = 10
const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'tmp', 'temp', 'cache', '.cache'])
const PROTECTED_FILES = new Set(['.env', '.env.example', 'session.enc', 'upstream.json', '.gitignore', 'package-lock.json'])
const PROTECTED_PREFIXES = ['.github/', '.env.', 'node_modules/']
const CORE_FILES = [
    'lib/main.js',
    'lib/start.js',
    'lib/utils/handler.js',
    'lib/utils/simple.js',
    'lib/utils/database.js',
    'lib/utils/plugins.js',
    'lib/utils/connection.js',
    'package.json'
]

function run(cmd, args, options = {}) {
    return new Promise(resolve => {
        let settled = false
        const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } }
        let child
        try {
            child = spawn(cmd, args, {
                cwd: options.cwd || ROOT,
                env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GCM_INTERACTIVE: 'never' },
                stdio: ['ignore', 'pipe', 'pipe']
            })
        } catch (err) {
            return resolve({ ok: false, out: '', err: err.message })
        }
        let out = ''
        let errOut = ''
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch {}
            done({ ok: false, out, err: `${cmd} timed out` })
        }, options.timeout || 120000)
        child.stdout.on('data', chunk => { out += chunk })
        child.stderr.on('data', chunk => { errOut += chunk })
        child.on('error', err => done({ ok: false, out, err: err.message }))
        child.on('close', code => done({ ok: code === 0, code, out: out.trim(), err: errOut.trim() }))
    })
}

const short = text => String(text || '').split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)
const shortSha = sha => String(sha || '').slice(0, 7)
const blobSha = buffer => crypto.createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')

function isProtected(rel) {
    if (PROTECTED_FILES.has(rel)) return true
    if (PROTECTED_PREFIXES.some(prefix => rel.startsWith(prefix))) return true
    if (rel.split('/').some(part => part.endsWith('.session') || part.endsWith('.session.json'))) return true
    return false
}

function walkLocal(dir = ROOT, prefix = '', out = new Map()) {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
    for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
            walkLocal(path.join(dir, entry.name), rel, out)
            continue
        }
        if (!entry.isFile()) continue
        try { out.set(rel, blobSha(fs.readFileSync(path.join(dir, entry.name)))) } catch {}
    }
    return out
}

function readManifest() {
    try { return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) } catch { return null }
}

function writeManifest(data) {
    fs.writeFileSync(MANIFEST, JSON.stringify(data, null, 2) + '\n')
}

async function fetchUpstream() {
    fs.rmSync(WORK_DIR, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(WORK_DIR), { recursive: true })
    const clone = await run('git', ['clone', '--depth', '1', '--single-branch', '--branch', UPSTREAM_BRANCH, UPSTREAM_URL, WORK_DIR], { timeout: 180000 })
    if (!clone.ok) throw new Error(`could not download upstream: ${short(clone.err || clone.out)}`)
    const head = await run('git', ['rev-parse', 'HEAD'], { cwd: WORK_DIR })
    const subject = await run('git', ['log', '-1', '--format=%s'], { cwd: WORK_DIR })
    const date = await run('git', ['log', '-1', '--format=%ad', '--date=short'], { cwd: WORK_DIR })
    const tree = await run('git', ['ls-tree', '-r', 'HEAD'], { cwd: WORK_DIR })
    if (!tree.ok) throw new Error('could not read the upstream file list')
    const files = new Map()
    for (const line of tree.out.split('\n')) {
        const match = /^\d+\s+\w+\s+([0-9a-f]+)\t(.+)$/.exec(line.trim())
        if (match) files.set(match[2], match[1])
    }
    return { commit: head.out.trim(), subject: subject.out, date: date.out, files }
}

async function baseTree(baseSha) {
    if (!baseSha) return null
    const has = await run('git', ['cat-file', '-e', `${baseSha}^{commit}`], { cwd: WORK_DIR })
    if (!has.ok) {
        const fetched = await run('git', ['fetch', '--depth', '1', 'origin', baseSha], { cwd: WORK_DIR, timeout: 180000 })
        if (!fetched.ok) return null
    }
    const tree = await run('git', ['ls-tree', '-r', baseSha], { cwd: WORK_DIR })
    if (!tree.ok) return null
    const files = new Map()
    for (const line of tree.out.split('\n')) {
        const match = /^\d+\s+\w+\s+([0-9a-f]+)\t(.+)$/.exec(line.trim())
        if (match) files.set(match[2], match[1])
    }
    return files
}

function buildPlan(base, upstream, local) {
    const plan = { add: [], update: [], keep: [], same: [], protected: [], removed: [] }
    for (const [rel, upstreamBlob] of upstream) {
        if (isProtected(rel)) { plan.protected.push(rel); continue }
        const localBlob = local.get(rel)
        if (!localBlob) plan.add.push(rel)
        else if (localBlob === upstreamBlob) plan.same.push(rel)
        else if (base && base.get(rel) === localBlob) plan.update.push(rel)
        else plan.keep.push(rel)
    }
    if (base) {
        for (const rel of base.keys()) {
            if (!upstream.has(rel) && local.has(rel) && !isProtected(rel)) plan.removed.push(rel)
        }
    }
    return plan
}

const listOf = (items, limit = LIST_LIMIT) => {
    if (!items.length) return 'none'
    const shown = items.slice(0, limit).join(', ')
    return items.length > limit ? `${shown} (+${items.length - limit} more)` : shown
}

function describe(info, base, plan) {
    const changes = plan.add.length + plan.update.length
    const lines = [
        '*HIROBOT update check*',
        `Upstream: HirooSy/HIROBOT ${UPSTREAM_BRANCH} ${shortSha(info.commit)} (${info.date})`,
        base ? `Your base: ${shortSha(base)}` : 'Your base: not recorded, so only new files can be added',
        '',
        `Files that would change: ${changes}`,
        `  new: ${plan.add.length}`,
        `  updated: ${plan.update.length}`,
        `  already up to date: ${plan.same.length}`,
        `  kept because you changed them: ${plan.keep.length}`,
        `  protected, never touched: ${plan.protected.length}`,
        `  gone upstream, kept here: ${plan.removed.length}`
    ]
    if (plan.add.length) lines.push('', `New: ${listOf(plan.add)}`)
    if (plan.add.length > 50) lines.push('', 'That many new files usually means upstream moved folders around. Your old folders stay where they are, so the bot may end up with both.')
    if (plan.update.length) lines.push('', `Updated: ${listOf(plan.update)}`)
    if (plan.keep.length) lines.push('', `Kept: ${listOf(plan.keep)}`)
    const coreRisk = CORE_FILES.filter(file => plan.keep.includes(file))
    if (coreRisk.length) lines.push('', `Warning: upstream also changed ${coreRisk.join(', ')}, which you keep, so new upstream code may expect a different version of it.`)
    if (changes > MAX_CHANGES_WITHOUT_FORCE) {
        lines.push('', `This is a big update (${changes} files, limit ${MAX_CHANGES_WITHOUT_FORCE}). Nothing was written.`, 'Send `.update apply force` only if you accept that it may break the bot.')
    } else {
        lines.push('', 'Nothing was written yet. Send `.update apply` to install it.')
    }
    return lines.join('\n')
}

function beginLock() {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    if (fs.existsSync(LOCK)) {
        const age = Date.now() - (fs.statSync(LOCK).mtimeMs || 0)
        if (age < 10 * 60 * 1000) return false
    }
    fs.writeFileSync(LOCK, String(process.pid))
    return true
}

const endLock = () => { try { fs.unlinkSync(LOCK) } catch {} }

async function commitAndPush(paths, message) {
    if (!fs.existsSync(path.join(ROOT, '.git'))) return { ok: false, reason: 'this folder is not a git checkout' }
    const add = await run('git', ['add', '--', ...paths], { cwd: ROOT })
    if (!add.ok) return { ok: false, reason: short(add.err) }
    const staged = await run('git', ['status', '--porcelain', '--', ...paths], { cwd: ROOT })
    if (!staged.out) return { ok: true, committed: false }
    const commit = await run('git', ['-c', 'user.name=HIROBOT', '-c', 'user.email=hirobot@users.noreply.github.com', 'commit', '-m', message, '--', ...paths], { cwd: ROOT })
    if (!commit.ok) return { ok: false, reason: short(commit.err || commit.out) }
    const branch = process.env.GITHUB_REF_NAME || UPSTREAM_BRANCH
    const push = await run('git', ['push', 'origin', `HEAD:${branch}`], { cwd: ROOT, timeout: 180000 })
    if (push.ok) return { ok: true, committed: true, pushed: true, branch }
    return { ok: true, committed: true, pushed: false, branch, reason: short(push.err || push.out).replace(/https:\/\/[^@\s]+@/g, 'https://***@') }
}

async function applyPlan(info, base, plan, manifest, force) {
    const changes = plan.add.length + plan.update.length
    if (!changes) return 'Nothing to apply: every file is either current, yours, or protected.'
    if (changes > MAX_CHANGES_WITHOUT_FORCE && !force) {
        return `Refused: this update would change ${changes} files (limit ${MAX_CHANGES_WITHOUT_FORCE}).\nNothing was written. Send \`.update apply force\` if you really want it.`
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(STATE_DIR, 'backups', stamp)
    const journal = { ts: stamp, backupDir, manifestBefore: manifest, files: [] }

    for (const rel of plan.update) {
        const target = path.join(ROOT, rel)
        const backup = path.join(backupDir, rel)
        fs.mkdirSync(path.dirname(backup), { recursive: true })
        fs.copyFileSync(target, backup)
        journal.files.push({ rel, action: 'update', backup })
    }
    for (const rel of plan.add) journal.files.push({ rel, action: 'add' })

    for (const rel of [...plan.add, ...plan.update]) {
        const source = path.join(WORK_DIR, rel)
        const target = path.join(ROOT, rel)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.copyFileSync(source, target)
    }

    const nextManifest = {
        ...(manifest || {}),
        upstream: UPSTREAM_URL,
        branch: UPSTREAM_BRANCH,
        base: base ? info.commit : (manifest?.base || null),
        updatedAt: new Date().toISOString(),
        note: 'Base commit of HirooSy/HIROBOT that this copy was last synced to. Used by .update to know which files you changed yourself.'
    }
    writeManifest(nextManifest)
    fs.writeFileSync(JOURNAL, JSON.stringify(journal, null, 2) + '\n')

    const changed = [...plan.add, ...plan.update, 'upstream.json']
    const commit = await commitAndPush(changed, `Update from upstream ${shortSha(info.commit)}`)
    const lines = [
        '*HIROBOT updated*',
        `Upstream ${shortSha(info.commit)} (${info.date}) ${info.subject || ''}`.trim(),
        `written: ${plan.add.length} new, ${plan.update.length} updated`,
        `kept: ${plan.keep.length} | protected: ${plan.protected.length}`,
        `backup: data/update/backups/${stamp}`
    ]
    if (commit.ok && commit.pushed) lines.push(`pushed to ${commit.branch}.`)
    else if (commit.ok && commit.committed) lines.push(`committed locally but the push failed (${commit.reason || 'unknown reason'}), so it is lost when this run ends.`)
    else if (commit.ok) lines.push('nothing to commit.')
    else lines.push(`not committed: ${commit.reason || 'unknown reason'}. Files changed on disk only.`)
    lines.push('', 'Send `.restart` to load the new code, or it loads at the next start.', 'If something breaks: `.update undo`.')
    return lines.join('\n')
}

async function undo() {
    let journal
    try { journal = JSON.parse(fs.readFileSync(JOURNAL, 'utf8')) } catch { return 'No update to undo.' }
    let restored = 0
    for (const file of journal.files || []) {
        const target = path.join(ROOT, file.rel)
        if (file.action === 'add') {
            try { fs.unlinkSync(target); restored++ } catch {}
        } else if (file.backup && fs.existsSync(file.backup)) {
            fs.mkdirSync(path.dirname(target), { recursive: true })
            fs.copyFileSync(file.backup, target)
            restored++
        }
    }
    if (journal.manifestBefore) writeManifest(journal.manifestBefore)
    try { fs.unlinkSync(JOURNAL) } catch {}
    const commit = await commitAndPush([...(journal.files || []).map(f => f.rel), 'upstream.json'], 'Undo upstream update')
    const lines = [`Undid the last update: ${restored} files restored.`]
    if (commit.ok && commit.pushed) lines.push(`pushed to ${commit.branch}.`)
    else if (commit.ok && commit.committed) lines.push('committed locally but the push failed.')
    else if (commit.ok) lines.push('nothing to commit.')
    else lines.push(`not committed: ${commit.reason || 'unknown reason'}.`)
    lines.push('Send `.restart` to reload.')
    return lines.join('\n')
}

async function takeFile(input) {
    const rel = String(input || '').replace(/^\.?\//, '').replace(/\\/g, '/')
    if (!rel) return 'Usage: .update take <file path>, for example `.update take lib/main.js`'
    if (isProtected(rel)) return `${rel} is protected and is never replaced.`
    if (!beginLock()) return 'Another update is running right now. Try again in a few minutes.'
    try {
        const info = await fetchUpstream()
        if (!info.files.has(rel)) return `${rel} does not exist in upstream ${shortSha(info.commit)}.`
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const target = path.join(ROOT, rel)
        let journal = null
        try { journal = JSON.parse(fs.readFileSync(JOURNAL, 'utf8')) } catch {}
        if (!journal) journal = { ts: stamp, backupDir: path.join(STATE_DIR, 'backups', stamp), manifestBefore: readManifest(), files: [] }
        if (fs.existsSync(target)) {
            const backup = path.join(journal.backupDir, rel)
            fs.mkdirSync(path.dirname(backup), { recursive: true })
            fs.copyFileSync(target, backup)
            journal.files.push({ rel, action: 'update', backup })
        } else {
            journal.files.push({ rel, action: 'add' })
        }
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.copyFileSync(path.join(WORK_DIR, rel), target)
        fs.mkdirSync(STATE_DIR, { recursive: true })
        fs.writeFileSync(JOURNAL, JSON.stringify(journal, null, 2) + '\n')
        const commit = await commitAndPush([rel], `Take ${rel} from upstream ${shortSha(info.commit)}`)
        const lines = [`Took ${rel} from upstream ${shortSha(info.commit)}.`]
        if (commit.ok && commit.pushed) lines.push(`pushed to ${commit.branch}.`)
        else if (commit.ok && commit.committed) lines.push('committed locally but the push failed, so it is lost when this run ends.')
        else if (commit.ok) lines.push('nothing to commit.')
        else lines.push(`not committed: ${commit.reason || 'unknown reason'}.`)
        lines.push('Send `.restart` to reload. `.update undo` puts it back.')
        return lines.join('\n')
    } catch (err) {
        return `Update failed: ${err.message}`
    } finally {
        endLock()
    }
}

const usage = prefix => [
    '*Upstream update* (owner only)',
    '',
    `${prefix}update - check github.com/HirooSy/HIROBOT and show what would change`,
    `${prefix}update apply - install it, keeping your own files`,
    `${prefix}update take <path> - take one file from upstream even if you changed it`,
    `${prefix}update undo - put back the files from the last update`,
    '',
    'Kept always: .env, session files, data/, .github/, package-lock.json and every file you changed yourself.',
    'No questions are asked, so it works on GitHub Actions.'
].join('\n')

let handler = async (m, { conn, args, usedPrefix }) => {
    const prefix = usedPrefix || '.'
    const action = (args[0] || '').toLowerCase()
    const force = args.slice(1).some(value => /^(force|yes|all)$/i.test(value))

    if (action === 'help') return conn.reply(m.chat, usage(prefix), m)
    if (action === 'undo') {
        if (!beginLock()) return conn.reply(m.chat, 'Another update is running right now. Try again in a few minutes.', m)
        try { return conn.reply(m.chat, await undo(), m) }
        catch (err) { return conn.reply(m.chat, `Undo failed: ${err.message}`, m) }
        finally { endLock() }
    }
    if (action === 'take') return conn.reply(m.chat, await takeFile(args[1]), m)
    if (action && action !== 'apply' && action !== 'check') return conn.reply(m.chat, usage(prefix), m)

    if (!fs.existsSync(path.join(ROOT, 'lib', 'main.js'))) {
        return conn.reply(m.chat, 'This folder does not look like the bot source (lib/main.js is missing). Nothing was done.', m)
    }
    if (!beginLock()) return conn.reply(m.chat, 'Another update is already running. Try again in a few minutes.', m)

    try {
        await conn.reply(m.chat, `Checking upstream ${UPSTREAM_URL} ...`, m).catch(() => {})
        const manifest = readManifest()
        const info = await fetchUpstream()
        const base = await baseTree(manifest?.base)
        const plan = buildPlan(base, info.files, walkLocal())
        if (action !== 'apply') return conn.reply(m.chat, describe(info, manifest?.base, plan), m)
        return conn.reply(m.chat, await applyPlan(info, base, plan, manifest, force), m)
    } catch (err) {
        return conn.reply(m.chat, `Update failed: ${err.message}`, m)
    } finally {
        endLock()
    }
}

handler.help = ['update', 'update apply', 'update take <path>', 'update undo']
handler.tags = ['owner']
handler.command = /^(update|upstream|updatebot)$/i
handler.description = 'Pull the latest source from the upstream HIROBOT repository'
handler.limit = 0
handler.platform = { whatsapp: true, discord: false }
handler.permission = { rowner: true }

export default handler
