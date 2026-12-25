// .anime — step-by-step anime lookup for HIROBOT
// name -> seasons/parts -> episodes -> official watch link
// Metadata: AniList GraphQL (no key), fallback Jikan v4 (no key).

const ANILIST_URL = 'https://graphql.anilist.co';
const JIKAN_URL = 'https://api.jikan.moe/v4';
const USER_AGENT = 'HIROBOT/1.0 (anime lookup)';
const TIMEOUT_MS = 14000;
const SESSION_TTL_MS = 6 * 60 * 1000;
const MAX_SEARCH = 6;
const MAX_LISTED_EPISODES = 25;

// chat|sender -> { step, query, results, chain, season, count, titles, at }
const sessions = new Map();

const MAIN_CHAIN = new Set(['PREQUEL', 'SEQUEL', 'PARENT']);

const STREAM_PRIORITY = [
 'Crunchyroll', 'Netflix', 'Hulu', 'Amazon Prime Video', 'Disney Plus',
 'ADN', 'Animation Digital Network', 'HIDIVE', 'Bilibili TV', 'iQ', 'WeTV',
 'YouTube', 'Anime Onegai', 'Wakanim', 'AnimeLab', 'Vimeo'
];

const MEDIA_FIELDS = `
 id idMal type format status seasonYear episodes averageScore popularity isAdult
 title { romaji english native }
 startDate { year month day }
 nextAiringEpisode { episode airingAt }
 streamingEpisodes { title url site }
 externalLinks { site url type }
 relations { edges { relationType node { id idMal type format seasonYear episodes status startDate { year month day } title { romaji english } } } }
`;

// ---------------------------------------------------------------- utilities

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractText(m) {
 if (!m) return '';
 if (typeof m.text === 'string' && m.text.trim()) return m.text.trim();
 const msg = m.message || {};
 const body = msg.conversation
 || msg.extendedTextMessage?.text
 || msg.imageMessage?.caption
 || msg.videoMessage?.caption
 || msg.documentMessage?.caption
 || '';
 return String(body || '').trim();
}

function startsWithPrefix(text, prefix) {
 if (!text) return false;
 const list = Array.isArray(prefix) ? prefix : [prefix];
 return list.some((p) => {
 if (!p) return false;
 if (p instanceof RegExp) {
 try { p.lastIndex = 0; const hit = p.test(text); p.lastIndex = 0; return hit; } catch { return false; }
 }
 return typeof p === 'string' && text.startsWith(p);
 });
}

function sessionKey(m) {
 const chat = m.chat || m.key?.remoteJid || '';
 const sender = m.sender || m.key?.participant || '';
 return `${chat}|${sender}`;
}

function getSession(m) {
 const key = sessionKey(m);
 const s = sessions.get(key);
 if (!s) return null;
 if (Date.now() - s.at > SESSION_TTL_MS) {
 sessions.delete(key);
 return null;
 }
 return s;
}

function saveSession(m, data) {
 if (sessions.size > 200) {
 const now = Date.now();
 for (const [key, value] of sessions) {
 if (now - value.at > SESSION_TTL_MS) sessions.delete(key);
 }
 }
 sessions.set(sessionKey(m), { ...data, at: Date.now() });
}

function dropSession(m) {
 sessions.delete(sessionKey(m));
}

async function react(m, emoji) {
 try { await m.react?.(emoji); } catch { /* ignore */ }
}

async function httpJson(url, { method = 'GET', body, headers, timeout = TIMEOUT_MS, tries = 2 } = {}) {
 let lastError;
 for (let attempt = 0; attempt < tries; attempt++) {
 const controller = new AbortController();
 const timer = setTimeout(() => controller.abort(), timeout);
 try {
 const res = await fetch(url, {
 method,
 headers: {
 Accept: 'application/json',
 'User-Agent': USER_AGENT,
 ...(body ? { 'Content-Type': 'application/json' } : {}),
 ...(headers || {})
 },
 body: body ? JSON.stringify(body) : undefined,
 signal: controller.signal
 });
 if (res.status === 429) {
 clearTimeout(timer);
 lastError = new Error('rate limited');
 await sleep(1200);
 continue;
 }
 if (!res.ok) throw new Error(`HTTP ${res.status}`);
 return await res.json();
 } catch (error) {
 lastError = error;
 if (attempt + 1 < tries) await sleep(700);
 } finally {
 clearTimeout(timer);
 }
 }
 throw lastError || new Error('request failed');
}

// --------------------------------------------------------------- AniList API

async function anilist(query, variables) {
 const payload = await httpJson(ANILIST_URL, { method: 'POST', body: { query, variables } });
 if (payload?.errors?.length) throw new Error(payload.errors[0]?.message || 'AniList error');
 return payload?.data || {};
}

function normalizeAniList(node) {
 if (!node || node.type !== 'ANIME') return null;
 return {
 source: 'anilist',
 id: node.id,
 idMal: node.idMal || null,
 title: node.title?.english || node.title?.romaji || node.title?.native || '?',
 titleNative: node.title?.native || node.title?.romaji || '',
 format: node.format || null,
 year: node.startDate?.year || node.seasonYear || null,
 startDate: node.startDate || null,
 episodes: node.episodes || null,
 nextEpisode: node.nextAiringEpisode?.episode || null,
 status: node.status || null,
 score: node.averageScore || null,
 popularity: node.popularity || null,
 streamingEpisodes: Array.isArray(node.streamingEpisodes) ? node.streamingEpisodes : [],
 links: Array.isArray(node.externalLinks) ? node.externalLinks : [],
 relations: (node.relations?.edges || []).map((edge) => ({
 rel: edge?.relationType,
 node: edge?.node || null
 })).filter((e) => e.node && e.node.type === 'ANIME')
 };
}

async function anilistSearch(query) {
 const data = await anilist(
 `query ($search: String) { Page(page: 1, perPage: 12) { media(search: $search, type: ANIME, isAdult: false, sort: SEARCH_MATCH) { ${MEDIA_FIELDS} } } }`,
 { search: query }
 );
 return rankSearchResults((data?.Page?.media || []).map(normalizeAniList).filter(Boolean));
}

async function anilistById(id) {
 const data = await anilist(`query ($id: Int) { Media(id: $id, type: ANIME) { ${MEDIA_FIELDS} } }`, { id: Number(id) });
 return normalizeAniList(data?.Media);
}

async function anilistByIds(ids) {
 if (!ids.length) return [];
 const data = await anilist(
 `query ($ids: [Int]) { Page(page: 1, perPage: 50) { media(id_in: $ids, type: ANIME) { ${MEDIA_FIELDS} } } }`,
 { ids: ids.map(Number) }
 );
 return (data?.Page?.media || []).map(normalizeAniList).filter(Boolean);
}

async function anilistByMalIds(ids) {
 if (!ids.length) return [];
 const data = await anilist(
 `query ($ids: [Int]) { Page(page: 1, perPage: 50) { media(idMal_in: $ids, type: ANIME) { ${MEDIA_FIELDS} } } }`,
 { ids: ids.map(Number) }
 );
 return (data?.Page?.media || []).map(normalizeAniList).filter(Boolean);
}

// ------------------------------------------------------------------ Jikan API

const SKIP_FORMATS = new Set(['SPECIAL', 'MUSIC']);
const FORMAT_RANK = ['TV', 'TV_SHORT', 'ONA', 'MOVIE', 'OVA'];

function rankSearchResults(list) {
 const cleaned = list.filter((item) => item && !item.isAdult && !SKIP_FORMATS.has(String(item.format || '').toUpperCase()));
 const formatRank = (item) => {
 const index = FORMAT_RANK.indexOf(String(item.format || '').toUpperCase());
 return index === -1 ? 99 : index;
 };
 return cleaned
 .sort((a, b) => {
 const fa = formatRank(a);
 const fb = formatRank(b);
 if (fa !== fb) return fa - fb;
 return (b.popularity || 0) - (a.popularity || 0);
 })
 .slice(0, MAX_SEARCH);
}

const JIKAN_REL = {
 prequel: 'PREQUEL',
 sequel: 'SEQUEL',
 'parent story': 'PARENT',
 'full story': 'PARENT'
};

function normalizeJikan(entry) {
 if (!entry) return null;
 const title = entry.title_english || entry.title || '?';
 return {
 source: 'jikan',
 id: null,
 idMal: entry.mal_id || null,
 title,
 titleNative: entry.title_japanese || entry.title || '',
 format: entry.type || null,
 year: entry.year || entry.aired?.prop?.from?.year || null,
 startDate: entry.aired?.prop?.from || null,
 episodes: entry.episodes || null,
 status: entry.status || null,
 score: entry.score ? Math.round(entry.score * 10) : null,
 popularity: entry.members || null,
 streamingEpisodes: [],
 links: [],
 relations: []
 };
}

async function jikanSearch(query) {
 const url = `${JIKAN_URL}/anime?q=${encodeURIComponent(query)}&limit=12&sfw&order_by=members&sort=desc`;
 const data = await httpJson(url, { timeout: 9000, tries: 1 });
 return rankSearchResults((data?.data || []).map(normalizeJikan).filter(Boolean));
}

async function jikanRelations(idMal) {
 const data = await httpJson(`${JIKAN_URL}/anime/${idMal}/relations`, { timeout: 8000, tries: 1 });
 const out = [];
 for (const group of data?.data || []) {
 const rel = JIKAN_REL[String(group?.relation || '').toLowerCase()];
 if (!rel) continue;
 for (const entry of group?.entry || []) {
 if (String(entry?.type || '').toLowerCase() !== 'anime') continue;
 out.push({ rel, node: { id: null, idMal: entry.mal_id, type: 'ANIME', title: { romaji: entry.name } } });
 }
 }
 return out;
}

async function jikanEpisodeTitles(idMal, count) {
 const titles = new Map();
 const pages = Math.min(3, Math.max(1, Math.ceil(Math.min(count || 100, 300) / 100)));
 for (let page = 1; page <= pages; page++) {
 try {
 const data = await httpJson(`${JIKAN_URL}/anime/${idMal}/episodes?page=${page}`, { timeout: 8000, tries: 1 });
 const rows = data?.data || [];
 if (!rows.length) break;
 for (const row of rows) {
 const num = Number(row?.mal_id);
 if (Number.isFinite(num) && row?.title) titles.set(num, String(row.title));
 }
 if (!data?.pagination?.has_next_page) break;
 } catch {
 break;
 }
 if (page < pages) await sleep(450);
 }
 return titles;
}

async function jikanLinks(idMal) {
 try {
 const data = await httpJson(`${JIKAN_URL}/anime/${idMal}/full`, { timeout: 8000, tries: 1 });
 const links = [];
 for (const [site, url] of Object.entries(data?.data?.streaming || {})) {
 if (url) links.push({ site, url, type: 'STREAMING' });
 }
 for (const ext of data?.data?.external || []) {
 if (ext?.url) links.push({ site: ext.name, url: ext.url, type: 'INFO' });
 }
 return links;
 } catch {
 return [];
 }
}

// ---------------------------------------------------------------- data layer

async function searchAnime(query) {
 try {
 const results = await anilistSearch(query);
 if (results.length) return results;
 } catch (error) {
 console.error('[anime] anilist search failed:', error?.message || error);
 }
 // Fallback: Jikan search, then re-attach AniList data when the MAL id is known.
 let results = [];
 try {
 results = await jikanSearch(query);
 } catch (error) {
 console.error('[anime] jikan search failed:', error?.message || error);
 return [];
 }
 const malIds = results.map((r) => r.idMal).filter(Boolean);
 if (malIds.length) {
 try {
 const rich = await anilistByMalIds(malIds);
 const byMal = new Map(rich.map((r) => [r.idMal, r]));
 results = results.map((r) => byMal.get(r.idMal) || r);
 } catch { /* keep plain Jikan rows */ }
 }
 return results;
}

async function jikanAnimeDetail(idMal) {
 try {
 const data = await httpJson(`${JIKAN_URL}/anime/${idMal}`, { timeout: 8000, tries: 1 });
 const item = data?.data;
 if (!item) return null;
 return {
 idMal: item.mal_id || idMal,
 episodes: item.episodes || null,
 title: item.title_english || item.title || null,
 year: item.year || item.aired?.prop?.from?.year || null,
 format: item.type || null
 };
 } catch {
 return null;
 }
}

async function loadFull(media) {
 if (media?.id) {
 try {
 const fresh = await anilistById(media.id);
 if (fresh) return fresh;
 } catch (error) {
 console.error('[anime] anilist by id failed:', error?.message || error);
 }
 }
 if (media?.idMal) {
 try {
 const rich = await anilistByMalIds([media.idMal]);
 if (rich.length) return rich[0];
 } catch { /* ignore */ }
 const detail = await jikanAnimeDetail(media.idMal);
 if (detail) {
 return {
 ...media,
 episodes: media.episodes || detail.episodes || null,
 title: media.title || detail.title || '?',
 year: media.year || detail.year || null,
 format: media.format || detail.format || null
 };
 }
 }
 return media;
}

function dateKey(media) {
 const d = media?.startDate || {};
 const year = d.year || media?.year || 9999;
 return [year, d.month || 13, d.day || 32];
}

function sortChronologically(list) {
 return list.slice().sort((a, b) => {
 const ka = dateKey(a);
 const kb = dateKey(b);
 for (let i = 0; i < 3; i++) {
 if (ka[i] !== kb[i]) return ka[i] - kb[i];
 }
 return (a.id || a.idMal || 0) - (b.id || b.idMal || 0);
 });
}

async function buildFranchise(media) {
 if (media?.id) {
 const seen = new Map();
 const root = { ...media };
 seen.set(root.id, root);

 // Walk PREQUEL/SEQUEL/PARENT links a few hops so long franchises
 // (Bleach, Naruto, One Piece parts) list every season in order.
 let frontier = [root];
 for (let hop = 0; hop < 4 && seen.size < 20; hop++) {
 const wanted = [];
 for (const node of frontier) {
 for (const edge of node.relations || []) {
 if (!MAIN_CHAIN.has(edge.rel)) continue;
 const id = edge.node?.id;
 if (id && !seen.has(id)) wanted.push(id);
 }
 }
 const unique = [...new Set(wanted)].filter((id) => !seen.has(id)).slice(0, 20 - seen.size);
 if (!unique.length) break;
 let nodes = [];
 try { nodes = await anilistByIds(unique); } catch { break; }
 const added = [];
 for (const node of nodes) {
 if (node?.id && !seen.has(node.id)) {
 seen.set(node.id, node);
 added.push(node);
 }
 }
 if (!added.length) break;
 frontier = added;
 }

 const keepFormats = new Set(['TV', 'TV_SHORT', 'ONA', 'OVA', 'MOVIE']);
 const chain = sortChronologically(
 [...seen.values()].filter((item) => item.id === root.id || keepFormats.has(item.format))
 );
 if (chain.length) return chain;
 }

 if (media?.idMal) {
 try {
 const rels = await jikanRelations(media.idMal);
 const malIds = [...new Set(rels.map((r) => r.node.idMal).filter(Boolean))];
 if (malIds.length) {
 let rich = [];
 try {
 rich = await anilistByMalIds(malIds.slice(0, 25));
 } catch {
 rich = rels
 .filter((r) => r.node.idMal)
 .map((r) => ({
 source: 'jikan',
 id: null,
 idMal: r.node.idMal,
 title: r.node.title?.romaji || '?',
 format: null,
 year: null,
 episodes: null,
 streamingEpisodes: [],
 links: [],
 relations: []
 }));
 }
 const chain = sortChronologically([media, ...rich].filter(Boolean));
 if (chain.length > 1) return chain;
 }
 } catch { /* ignore */ }
 }

 return [media];
}

function episodeNumberFromTitle(title) {
 const text = String(title || '');
 const hit = text.match(/(?:episode|ep\.?|e)\s*#?\s*(\d{1,4})/i) || text.match(/^\s*(\d{1,4})\b/);
 return hit ? Number(hit[1]) : null;
}

function stripEpisodePrefix(title, num) {
 const text = String(title || '').trim();
 const cleaned = text
 .replace(new RegExp(`^\\s*(?:episode|ep\\.?)\\s*#?\\s*${num}\\s*[-–—:.|]\\s*`, 'i'), '')
 .replace(new RegExp(`^\\s*${num}\\s*[-–—:.|]\\s*`), '')
 .trim();
 return cleaned || text;
}

function episodeTitlesFromStreaming(media) {
 const titles = new Map();
 for (const entry of media?.streamingEpisodes || []) {
 const num = episodeNumberFromTitle(entry?.title);
 if (!num) continue;
 const cleaned = stripEpisodePrefix(entry.title, num);
 // Crunchyroll/AniList often ship placeholder titles; treat them as unknown.
 if (!cleaned || /^untitled$/i.test(cleaned) || /^episode\s*\d+$/i.test(cleaned)) continue;
 if (!titles.has(num)) titles.set(num, cleaned);
 }
 return titles;
}

async function loadEpisodes(media) {
 const full = await loadFull(media);
 const titles = episodeTitlesFromStreaming(full);
 let count = full?.episodes || null;
 if (!count && full?.nextEpisode) count = Math.max(1, full.nextEpisode - 1);

 if (!titles.size && full?.idMal && (!count || count <= 120)) {
 const jikanTitles = await jikanEpisodeTitles(full.idMal, count || 100);
 for (const [num, title] of jikanTitles) if (!titles.has(num)) titles.set(num, title);
 if (!count && jikanTitles.size) count = jikanTitles.size;
 }

 if (!count && titles.size) count = Math.max(...titles.keys());
 return { media: full, count, titles };
}

function isSocialOrChannel(url) {
 const u = String(url || '').toLowerCase();
 if (!u) return true;
 if (u.includes('twitter.com') || u.includes('x.com/') || u.includes('instagram.com') || u.includes('tiktok.com') || u.includes('facebook.com')) return true;
 if (u.includes('youtube.com/@') || u.includes('youtube.com/channel') || u.includes('youtube.com/c/')) return true;
 return false;
}

function streamingSites(media) {
 const list = (media?.links || [])
 .filter((l) => String(l?.type || '').toUpperCase() === 'STREAMING' && l?.url && !isSocialOrChannel(l.url))
 .map((l) => ({ site: l.site || 'Streaming', url: l.url }));
 const rank = (site) => {
 const i = STREAM_PRIORITY.findIndex((name) => String(site || '').toLowerCase().includes(name.toLowerCase()));
 return i === -1 ? 999 : i;
 };
 return list.sort((a, b) => rank(a.site) - rank(b.site));
}

function episodeWatchLink(media, episode) {
 const wanted = Number(episode);
 for (const entry of media?.streamingEpisodes || []) {
 const num = episodeNumberFromTitle(entry?.title);
 if (num === wanted && entry?.url) {
 return { site: entry.site || 'Streaming', url: entry.url };
 }
 }
 return null;
}

// ---------------------------------------------------------------- formatting

function clip(text, max) {
 const value = String(text || '').replace(/\s+/g, ' ').trim();
 return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function episodeCountOf(media) {
 if (!media) return null;
 if (media.episodes) return media.episodes;
 if (media.nextEpisode) return Math.max(1, media.nextEpisode - 1);
 return null;
}

function formatEpisodesCount(count) {
 if (!count) return '؟ حلقة';
 return `${count} حلقة`;
}

function formatSearch(query, results) {
 const lines = [`*نتائج البحث:* ${clip(query, 60)}`, ''];
 results.forEach((item, index) => {
 const bits = [item.year, item.format, formatEpisodesCount(episodeCountOf(item))].filter(Boolean);
 lines.push(`${index + 1}. ${clip(item.title, 60)}${bits.length ? ` (${bits.join(' · ')})` : ''}`);
 });
 lines.push('', 'اكتب الرقم ديال الأنمي اللي بغيت (0 = إلغاء)');
 return lines.join('\n');
}

function formatSeasons(rootTitle, chain) {
 const lines = [`*${clip(rootTitle, 60)}* — المواسم/الأجزاء`, ''];
 chain.forEach((item, index) => {
 const bits = [item.year, item.format, formatEpisodesCount(episodeCountOf(item))].filter(Boolean);
 lines.push(`${index + 1}. ${clip(item.title, 60)}${bits.length ? ` (${bits.join(' · ')})` : ''}`);
 });
 lines.push('', 'اكتب رقم الموسم (0 = إلغاء)');
 return lines.join('\n');
}

function formatEpisodes(season, count, titles) {
 const header = `*${clip(season.title, 60)}* — ${formatEpisodesCount(count)}`;
 const body = [];
 const known = [...titles.keys()].sort((a, b) => a - b);
 const startsAtOne = known.length > 0 && known[0] === 1;
 const contiguous = startsAtOne && known.slice(0, MAX_LISTED_EPISODES).every((num, index) => num === index + 1);

 if (known.length && contiguous) {
 for (const num of known.slice(0, MAX_LISTED_EPISODES)) {
 body.push(`${num}. ${clip(titles.get(num), 60)}`);
 }
 const listed = Math.min(known.length, MAX_LISTED_EPISODES);
 const remaining = count ? count - listed : 0;
 if (remaining > 0) body.push(`… و ${remaining} حلقة أخرى`);
 } else if (count && count <= MAX_LISTED_EPISODES) {
 for (let i = 1; i <= count; i++) {
 const title = titles.get(i);
 body.push(title ? `${i}. ${clip(title, 60)}` : `${i}. الحلقة ${i}`);
 }
 }

 const footer = count ? `اكتب رقم الحلقة (1-${count}) · 0 = إلغاء` : 'اكتب رقم الحلقة · 0 = إلغاء';
 return [header, ...(body.length ? ['', ...body] : []), '', footer].join('\n');
}

function formatEpisodeLink(season, episode, title, direct, sites, totalCount) {
 const head = [`*${clip(season.title, 60)}* — الحلقة ${episode}`];
 if (title) head.push(clip(title, 90));
 const meta = [season.format, season.year, formatEpisodesCount(totalCount || episodeCountOf(season))].filter(Boolean);
 if (meta.length) head.push(meta.join(' · '));

 const blocks = [head.join('\n')];

 if (direct) {
 blocks.push(`▶️ ${direct.site}\n${direct.url}`);
 const others = [];
 for (const site of sites) {
 if (site.url === direct.url || site.site === direct.site) continue;
 if (others.some((s) => s.site === site.site)) continue;
 others.push(site);
 }
 if (others.length) blocks.push(`شوف حتى: ${others.slice(0, 2).map((s) => s.site).join(' · ')}`);
 blocks.push('روابط رسمية. التوفّر كيختلف حسب المنطقة.');
 return blocks.join('\n\n');
 }

 if (sites.length) {
 const unique = [];
 for (const site of sites) if (!unique.some((s) => s.site === site.site)) unique.push(site);
 blocks.push(
 `ما لقيتش رابط مباشر لهاد الحلقة، ولكن الأنمي موجود رسمياً ف:\n${unique
 .slice(0, 3)
 .map((s) => `▶️ ${s.site}\n${s.url}`)
 .join('\n')}`
 );
 blocks.push(`حلّ الحلقة ${episode} من تما. التوفّر كيختلف حسب المنطقة.`);
 return blocks.join('\n\n');
 }

 blocks.push('ما لقيتش رابط رسمي لهاد الحلقة فالمصدر.');
 if (season.id) blocks.push(`المصدر: https://anilist.co/anime/${season.id}`);
 return blocks.join('\n\n');
}

// ------------------------------------------------------------------- the flow

function isCancel(text) {
 const value = String(text || '').trim().toLowerCase();
 return ['0', 'cancel', 'الغاء', 'إلغاء', 'لاغي', 'لا', 'خروج'].includes(value);
}

async function startSearch(conn, m, query) {
 const clean = String(query || '').trim();
 if (clean.length < 2) {
 dropSession(m);
 return m.reply('اكتب اسم الأنمي من بعد الأمر.\nمثال: .anime naruto');
 }
 await react(m, '🔍');
 const results = await searchAnime(clean);
 if (!results.length) {
 dropSession(m);
 return m.reply(`ما لقيتش شي أنمي بهاد الاسم: ${clip(clean, 40)}\nعاود بالاسم بالإنجليزية أو باليابانية.`);
 }
 saveSession(m, { step: 'pick', query: clean, results });
 return m.reply(formatSearch(clean, results));
}

async function pickAnime(conn, m, index) {
 const session = getSession(m);
 if (!session || session.step !== 'pick') return false;
 const chosen = session.results[index - 1];
 if (!chosen) {
 await m.reply(`الرقم خاصو يكون بين 1 و ${session.results.length}. (0 = إلغاء)`);
 return true;
 }
 await react(m, '📺');
 const chain = await buildFranchise(chosen);
 if (chain.length > 1) {
 saveSession(m, { step: 'season', query: session.query, chain });
 await m.reply(formatSeasons(chosen.title, chain));
 return true;
 }
 const season = chain[0] || chosen;
 const { count, titles, media } = await loadEpisodes(season);
 saveSession(m, { step: 'episode', query: session.query, season: media || season, count, titles });
 await m.reply(formatEpisodes(media || season, count, titles));
 return true;
}

async function pickSeason(conn, m, index) {
 const session = getSession(m);
 if (!session || session.step !== 'season') return false;
 const season = session.chain[index - 1];
 if (!season) {
 await m.reply(`الرقم خاصو يكون بين 1 و ${session.chain.length}. (0 = إلغاء)`);
 return true;
 }
 await react(m, '📺');
 const { count, titles, media } = await loadEpisodes(season);
 saveSession(m, { step: 'episode', query: session.query, season: media || season, count, titles });
 await m.reply(formatEpisodes(media || season, count, titles));
 return true;
}

async function pickEpisode(conn, m, number) {
 const session = getSession(m);
 if (!session || session.step !== 'episode') return false;
 const count = session.count;
 if (count && (number < 1 || number > count)) {
 await m.reply(`الرقم خاصو يكون بين 1 و ${count}. (0 = إلغاء)`);
 return true;
 }
 await react(m, '🔗');
 const season = session.season;
 const titles = session.titles || new Map();
 const direct = episodeWatchLink(season, number);
 let sites = streamingSites(season);
 if (!sites.length && season.idMal) sites = (await jikanLinks(season.idMal)).filter((l) => l.type === 'STREAMING');
 const title = titles.get(number) || '';
 dropSession(m);
 await m.reply(formatEpisodeLink(season, number, title, direct, sites, count));
 return true;
}

// Shared by the command and by the plain-text reply hook.
async function handleInput(conn, m, raw, options = {}) {
 const fromCommand = Boolean(options.fromCommand);
 const text = String(raw || '').trim();
 const session = getSession(m);
 if (!session) return false;
 if (!text) return false;

 if (isCancel(text)) {
 dropSession(m);
 await m.reply('❌ تلغى. باش تبدا من جديد: .anime <اسم الأنمي>');
 return true;
 }

 if (!/^\d{1,4}$/.test(text)) {
 // At the search step a plain name is a new search; later on, ask for a number.
 if (fromCommand || session.step === 'pick') {
 await startSearch(conn, m, text);
 return true;
 }
 await m.reply('خاصني رقم. كتب رقم من اللائحة، ولا 0 باش تلغي.');
 return true;
 }

 const number = Number(text);
 if (number === 0) {
 dropSession(m);
 await m.reply('❌ تلغى.');
 return true;
 }

 if (session.step === 'pick') return pickAnime(conn, m, number);
 if (session.step === 'season') return pickSeason(conn, m, number);
 if (session.step === 'episode') return pickEpisode(conn, m, number);
 dropSession(m);
 return false;
}

let handler = async (m, { conn, text, usedPrefix, command }) => {
 try {
 const input = String(text || '').trim();
 if (!input) {
 const existing = getSession(m);
 if (existing) {
 return m.reply('عندك اختيار مفتوح. اكتب الرقم، ولا 0 باش تلغيه.');
 }
 return m.reply(
 `*الأنمي* — اسم → موسم → حلقات → رابط\n\n` +
 `مثال: ${usedPrefix + command} naruto\n\n` +
 `من بعد كتب الرقم ديال اللي بغيت. 0 = إلغاء`
 );
 }
 const consumed = await handleInput(conn, m, input, { fromCommand: true });
 if (!consumed) await startSearch(conn, m, input);
 } catch (error) {
 console.error('[anime] command failed:', error?.message || error);
 await m.reply('وقع مشكل فالبحث. عاود من بعد شوية.');
 }
};

handler.command = ['anime', 'انمي', 'أنمي'];
handler.tags = ['internet', 'anime'];
handler.description = 'Search an anime: seasons, episodes and an official watch link';
handler.help = [
 'anime ',
 { command: 'anime', name: 'text', description: 'Anime name', type: 'string', required: true }
];

// Plain-text hook: while a lookup is open, a bare number picks the next step.
handler.all = async function (m) {
 try {
 if (!m || m.fromMe || m.isBaileys) return;
 const chat = m.chat || m.key?.remoteJid || '';
 if (!chat) return;
 if (chat === 'status@broadcast' || chat.endsWith('@broadcast') || chat.endsWith('@newsletter')) return;
 const botId = this?.user?.jid || this?.user?.id;
 if (botId && m.sender === botId) return;

 const session = getSession(m);
 if (!session) return;

 const text = extractText(m);
 if (!text) return;
 const prefix = this?.prefix ?? global?.prefix;
 if (startsWithPrefix(text, prefix)) return;

 await handleInput(this, m, text);
 } catch (error) {
 console.error('[anime] flow failed:', error?.message || error);
 }
};

handler.platform = { whatsapp: true, discord: false };

export default handler;

// Exposed for local tests only; the bot loader uses the default export.
export const _test = {
 sessions,
 searchAnime,
 buildFranchise,
 loadEpisodes,
 episodeWatchLink,
 streamingSites,
 formatSearch,
 formatSeasons,
 formatEpisodes,
 formatEpisodeLink,
 handleInput,
 getSession,
 dropSession,
 episodeNumberFromTitle
};
