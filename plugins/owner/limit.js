import { ensureUserDefaults } from '../../lib/utils/database.js'

const REFILL_MINUTES = 10
const MAX_CAP = 100000

const tierCap = data => Number(global.config?.tier?.[data?.level]?.limitCapacity ?? global.settings?.tier?.[data?.level]?.limitCapacity) || 10
const capOf = data => Math.max(tierCap(data), Number(data?.limitCap) || 0)
const digitsOf = value => String(value || '').replace(/[^\d]/g, '')
const ownerCountryCode = () => {
    const first = (global.config?.owner || [])[0] || ''
    const digits = digitsOf(first)
    return digits.length > 3 ? digits.slice(0, 3) : '212'
}
function normalizeNumber(input) {
    let digits = digitsOf(input)
    if (!digits) return String(input || '')
    if (digits.startsWith('00')) digits = digits.slice(2)
    if (digits.startsWith('0') && digits.length >= 9) digits = ownerCountryCode() + digits.replace(/^0+/, '')
    return digits
}
const sameJid = (a, b) => String(a || '') === String(b || '')

function entries() {
    const users = global.db?.data?.users || {}
    return Object.entries(users).filter(([key, data]) => !key.startsWith('bf:') && data && typeof data === 'object')
}

function primaryKeyOf(key, data) {
    if (data?.number?.endsWith('@s.whatsapp.net')) return data.number
    if (key.endsWith('@s.whatsapp.net')) return key
    return key
}

function siblingKeys(targetKey, data) {
    const wantNumber = digitsOf(data?.number || targetKey)
    const wantLid = String(data?.lid || '')
    const keys = new Set([targetKey])
    for (const [key, other] of entries()) {
        const digits = digitsOf(other?.number || key)
        if ((wantNumber && digits === wantNumber) || (wantLid && String(other?.lid || '') === wantLid)) keys.add(key)
    }
    return [...keys]
}

function writeCap(targetKey, data, nextCap, nextLimit) {
    for (const key of siblingKeys(targetKey, data)) {
        const record = global.db?.data?.users?.[key]
        if (!record) continue
        record.limitCap = nextCap
        record.limit = nextLimit
    }
}

function clearCap(targetKey, data, nextLimit) {
    for (const key of siblingKeys(targetKey, data)) {
        const record = global.db?.data?.users?.[key]
        if (!record) continue
        delete record.limitCap
        record.limit = nextLimit
    }
}

function findUsers(input) {
    const want = digitsOf(input)
    if (!want) return []
    const exact = []
    const suffix = []
    for (const [key, data] of entries()) {
        const keys = [key, data.number, data.lid, data.jid].filter(Boolean)
        if (keys.some(value => sameJid(value, input) || digitsOf(value) === want)) exact.push({ key, data })
        else if (want.length >= 7 && keys.some(value => digitsOf(value).endsWith(want))) suffix.push({ key, data })
    }
    const found = exact.length ? exact : suffix
    const seen = new Set()
    return found.filter(({ key, data }) => {
        const primary = primaryKeyOf(key, data)
        if (seen.has(primary)) return false
        seen.add(primary)
        return true
    })
}

function labelOf(key, data) {
    const number = digitsOf(data?.number || key)
    const name = data?.name ? ` (${String(data.name).slice(0, 24)})` : ''
    return `+${number}${name}`
}

function statusLine(key, data) {
    const cap = capOf(data)
    const tier = tierCap(data)
    const override = Number(data?.limitCap) || 0
    const extra = override > tier ? ` [override ${override}]` : ''
    return `${labelOf(key, data)}\n  limit: ${Number(data?.limit) || 0}/${cap}${extra} | tier ${data?.level ?? 0} (${tier}) | ${data?.registered ? 'registered' : 'not registered'}${data?.premium ? ' | premium' : ''}`
}

const usage = prefix => [
    '*Limit manager* (owner only)',
    '',
    `${prefix}limit <number> - show one person's limit`,
    `${prefix}limit <number> <amount> - set their cap and fill it now`,
    `${prefix}limit <number> +<amount> - add to their cap and fill it now`,
    `${prefix}limit <number> reset - back to the normal tier cap`,
    `${prefix}limit list - everyone with an override`,
    '',
    `Example: ${prefix}limit 212612345678 50`,
    `Refill: +1 every ${REFILL_MINUTES} min up to the cap.`,
    `مثال: ${prefix}limit 212612345678 50`
].join('\n')

let handler = async (m, { conn, args, usedPrefix, command }) => {
    const prefix = usedPrefix || '.'
    const first = (args[0] || '').toLowerCase()

    if (!args.length || first === 'help') return conn.reply(m.chat, usage(prefix), m)

    if (first === 'list' || first === 'all') {
        const rows = entries()
            .filter(([, data]) => Number(data?.limitCap) > 0)
            .map(([key, data]) => statusLine(key, data))
        return conn.reply(m.chat, rows.length ? `*People with extra limit*\n\n${rows.join('\n\n')}` : 'No one has an extra limit right now.', m)
    }

    const wanted = normalizeNumber(args[0])
    let matches = findUsers(wanted)
    if (!matches.length) {
        const want = digitsOf(wanted)
        if (want.length >= 10 && !want.startsWith('0')) {
            matches = [{ key: `${want}@s.whatsapp.net`, data: ensureUserDefaults(`${want}@s.whatsapp.net`) }]
        }
    }
    if (!matches.length) {
        return conn.reply(m.chat, `No saved user matches *${args[0]}*.\nSend the full number with the country code, e.g. ${prefix}limit 212612345678 50\nLocal numbers starting with 0 cannot be matched.`, m)
    }
    if (matches.length > 1) {
        const list = matches.slice(0, 8).map(({ key, data }) => `- ${labelOf(key, data)}`).join('\n')
        return conn.reply(m.chat, `More than one person matches *${args[0]}*:\n${list}\n\nSend the full number with the country code.`, m)
    }

    const { key, data: found } = matches[0]
    const targetKey = primaryKeyOf(key, found)
    const data = ensureUserDefaults(targetKey)
    const mode = (args[1] || '').toLowerCase()

    if (!mode) return conn.reply(m.chat, statusLine(targetKey, data), m)

    const before = { cap: capOf(data), limit: Number(data.limit) || 0, tier: tierCap(data) }

    if (mode === 'reset' || mode === 'clear' || mode === 'remove') {
        if (!Number(data.limitCap)) return conn.reply(m.chat, `${labelOf(targetKey, data)} has no override; cap is already the tier cap (${before.tier}).`, m)
        clearCap(targetKey, data, before.tier)
        data.limit = before.tier
        await global.db.write().catch(() => {})
        return conn.reply(m.chat, `Reset ${labelOf(targetKey, data)}\ncap: ${before.cap} -> ${before.tier}\nlimit: ${data.limit}/${before.tier}`, m)
    }

    const raw = mode.replace(/\s+/g, '')
    const add = raw.startsWith('+')
    const amount = Number(raw.replace(/^\+/, ''))
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount) || amount > MAX_CAP) {
        return conn.reply(m.chat, `Amount must be a whole number above 0 (max ${MAX_CAP}).\n${prefix}limit ${digitsOf(targetKey)} 50`, m)
    }

    const base = before.cap
    const nextCap = Math.min(MAX_CAP, add ? base + amount : Math.max(before.tier, amount))
    const filled = add ? before.limit + amount : Math.max(before.limit, amount)
    const nextLimit = Math.min(nextCap, filled)
    writeCap(targetKey, data, nextCap, nextLimit)
    data.limitCap = nextCap
    data.limit = nextLimit
    await global.db.write().catch(() => {})

    const lines = [
        `*Limit updated*`,
        labelOf(targetKey, data),
        `cap: ${base} -> ${nextCap}${before.tier > nextCap ? ` (tier cap ${before.tier} still applies)` : ''}`,
        `limit now: ${data.limit}/${capOf(data)}`,
        ``,
        `Refill: +1 every ${REFILL_MINUTES} min up to ${capOf(data)}.`,
        `No owner powers were given.`,
        `إعادة الضبط: ${prefix}limit ${digitsOf(targetKey)} reset`
    ]
    return conn.reply(m.chat, lines.join('\n'), m)
}

handler.help = ['limit <number> <amount|reset>', 'limit list']
handler.tags = ['owner']
handler.command = /^(limit|limits|setlimit)$/i
handler.description = 'Give one person extra limit without making them owner'
handler.limit = 0
handler.platform = { whatsapp: true, discord: false }
handler.permission = { rowner: true }

export default handler
