import { spawn, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const BIN_DIR = path.join(process.cwd(), 'data', 'bin')
const BIN = path.join(BIN_DIR, 'yt-dlp')
const DOWNLOAD_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp'
const COOKIE_CANDIDATES = [process.env.YT_COOKIES_FILE, path.join(process.cwd(), 'data', 'yt-cookies.txt')].filter(Boolean)
const MAX_BYTES = 120 * 1024 * 1024
const TIMEOUT_MS = 180000
// The android clients hand out a plain progressive stream without needing a
// signed-in session or a PO token, which the web client now demands from server
// IPs. android_vr is the fallback when android is rate limited.
const PLAYER_CLIENTS = 'youtube:player_client=android,android_vr'

const exists = file => {
    try { return fs.statSync(file).size > 0 } catch { return false }
}

export function cookiesFile() {
    for (const file of COOKIE_CANDIDATES) if (exists(file)) return file
    return null
}

function binaryPath() {
    if (exists(BIN)) return BIN
    const which = spawnSync('yt-dlp', ['--version'], { stdio: 'ignore' })
    return which.status === 0 ? 'yt-dlp' : null
}

// yt-dlp alone is enough now: cookies only add formats, they are no longer required.
export function ytdlpReady() {
    return Boolean(binaryPath())
}

async function downloadBinary() {
    if (binaryPath()) return true
    fs.mkdirSync(BIN_DIR, { recursive: true })
    const res = await fetch(DOWNLOAD_URL, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`yt-dlp download failed with status ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length < 1024 * 1024) throw new Error('yt-dlp download looks incomplete')
    fs.writeFileSync(BIN, buffer, { mode: 0o755 })
    return true
}

function run(args, cwd) {
    return new Promise((resolve, reject) => {
        const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], cwd })
        const chunks = []
        let size = 0
        let stderr = ''
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch {}
            reject(new Error('yt-dlp timed out'))
        }, TIMEOUT_MS)
        child.stdout.on('data', chunk => {
            size += chunk.length
            if (size > MAX_BYTES) {
                try { child.kill('SIGKILL') } catch {}
                clearTimeout(timer)
                reject(new Error('yt-dlp output is too large'))
                return
            }
            chunks.push(chunk)
        })
        child.stderr.on('data', chunk => { stderr += chunk })
        child.on('error', err => { clearTimeout(timer); reject(err) })
        child.on('close', code => {
            clearTimeout(timer)
            if (code !== 0) return reject(new Error((stderr.split('\n').filter(Boolean).pop() || `yt-dlp exited with ${code}`).slice(0, 300)))
            resolve(Buffer.concat(chunks))
        })
    })
}

export async function prefetch() {
    try {
        await downloadBinary()
        return ytdlpReady()
    } catch {
        return false
    }
}

function baseArgs(bin, cookies, client = PLAYER_CLIENTS) {
    const args = [
        bin, '-q', '--no-warnings', '--no-playlist', '--no-progress',
        '--extractor-args', client
    ]
    if (cookies) args.push('--cookies', cookies)
    return args
}

// Some videos refuse the android client ("Sign in to confirm you're not a bot")
// while android_vr still hands out the stream, so retry once with it alone.
const FALLBACK_CLIENT = 'youtube:player_client=android_vr'

async function withFallback(task, cookies) {
    try {
        return await task(PLAYER_CLIENTS, cookies)
    } catch (err) {
        try {
            return await task(FALLBACK_CLIENT, cookies)
        } catch {
            // A signed-in session can make YouTube refuse to serve any format at
            // all (a flagged or rate-limited account), which would break ordinary
            // downloads. Anonymous still works, so try once without the cookies.
            if (cookies) {
                try {
                    return await task(FALLBACK_CLIENT, null)
                } catch {}
            }
            throw err
        }
    }
}

async function downloadAudio(bin, cookies, url) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hirobot-audio-'))
    try {
        const template = path.join(dir, 'track.%(ext)s')
        await withFallback((client, ck) => run([
            ...baseArgs(bin, ck, client),
            '-f', '18/b',
            '-x', '--audio-format', 'm4a',
            '-o', template,
            url
        ]), cookies)
        const produced = fs.readdirSync(dir).find(name => name.endsWith('.m4a')) || fs.readdirSync(dir)[0]
        if (!produced) throw new Error('yt-dlp produced no audio file')
        const buffer = fs.readFileSync(path.join(dir, produced))
        if (!buffer.length) throw new Error('yt-dlp produced an empty audio file')
        return { buffer, mime: 'audio/mp4' }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

const GATED_CHANNEL = /vevo|topic|records|music|official|universal|sony|warner|label/i

export async function searchCandidates(query, limit = 6) {
    try {
        await downloadBinary()
        const bin = binaryPath()
        if (!bin) return []
        const out = await run([...baseArgs(bin, null), '--flat-playlist', '--print', '%(id)s\t%(title)s\t%(channel)s', `ytsearch${limit}:${query}`])
        return String(out)
            .split('\n')
            .map(line => line.split('\t'))
            .filter(parts => parts[0] && parts[0].trim())
            .map(parts => ({ id: parts[0].trim(), title: (parts[1] || '').trim(), channel: (parts[2] || '').trim() }))
    } catch {
        return []
    }
}

export async function searchIds(query, limit = 5) {
    const candidates = await searchCandidates(query, limit)
    return candidates.map(item => item.id)
}

// Ordinary uploads download anonymously far more often than label/VEVO uploads,
// which YouTube keeps behind a sign-in. Put the plain ones first.
export function rankCandidates(candidates) {
    return [...candidates].sort((a, b) => Number(GATED_CHANNEL.test(a.channel || a.title || '')) - Number(GATED_CHANNEL.test(b.channel || b.title || '')))
}

export async function ytdlpDownload(type, url, options = {}) {
    await downloadBinary()
    const bin = binaryPath()
    if (!bin) throw new Error('yt-dlp is not available')
    const cookies = cookiesFile()
    if (type === 'audio') return downloadAudio(bin, cookies, url)

    const height = Number(options.maxHeight) || 720
    const format = `b[height<=${height}][ext=mp4]/b[height<=${height}]/18/b`
    const buffer = await withFallback((client, ck) => run([
        ...baseArgs(bin, ck, client),
        '-f', format,
        '-o', '-',
        url
    ]), cookies)
    if (!buffer.length) throw new Error('yt-dlp returned no data')
    return { buffer, mime: 'video/mp4' }
}
