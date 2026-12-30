import { spawn, spawnSync } from 'child_process'
import fs from 'fs'
import path from 'path'

const BIN_DIR = path.join(process.cwd(), 'data', 'bin')
const BIN = path.join(BIN_DIR, 'yt-dlp')
const DOWNLOAD_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp'
const COOKIE_CANDIDATES = [process.env.YT_COOKIES_FILE, path.join(process.cwd(), 'data', 'yt-cookies.txt')].filter(Boolean)
const MAX_BYTES = 120 * 1024 * 1024
const TIMEOUT_MS = 180000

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

export function ytdlpReady() {
    return Boolean(cookiesFile() && binaryPath())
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

function run(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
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

export async function ytdlpDownload(type, url, options = {}) {
    const cookies = cookiesFile()
    if (!cookies) throw new Error('yt-dlp needs a cookies file')
    await downloadBinary()
    const bin = binaryPath()
    if (!bin) throw new Error('yt-dlp is not available')
    const format = type === 'audio'
        ? 'ba[ext=m4a]/ba/b'
        : `b[height<=${Number(options.maxHeight) || 720}][ext=mp4]/b[height<=${Number(options.maxHeight) || 720}]/b`
    const buffer = await run([
        bin, '-q', '--no-warnings', '--no-playlist', '--no-progress',
        '--cookies', cookies,
        '-f', format,
        '-o', '-',
        url
    ])
    if (!buffer.length) throw new Error('yt-dlp returned no data')
    return { buffer, mime: type === 'audio' ? 'audio/mp4' : 'video/mp4' }
}
