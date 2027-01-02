import axios from "hiro/axios";
import { ytdlpReady, ytdlpDownload, searchCandidates, rankCandidates } from "../../utils/ytdlp.js";

const browserUa = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36';
const musicfabReferer = 'https://musicfab.io/v1/spotify-to-mp3/';

function parseJson(d) {
    if (typeof d === "string") { try { return JSON.parse(d) } catch (_) { return null } }
    return d
}

function musicfabPost(spotifyUrl) {
    return axios.post('https://musicfab.io/api/spotify/', { url: spotifyUrl }, {
        headers: {
            'Accept': '*/*',
            'Content-Type': 'application/json',
            'Origin': 'https://musicfab.io',
            'Referer': musicfabReferer,
            'User-Agent': browserUa
        },
        timeout: 60000,
        validateStatus: s => s < 600,
        transformResponse: [v => v]
    });
}

async function musicfabSearch(query) {
    const r = await musicfabPost('https://open.spotify.com/search/' + encodeURIComponent(query));
    const tracks = parseJson(r.data)?.data?.collection?.tracks;
    if (r.status >= 400 || !Array.isArray(tracks)) throw new Error('musicfab search: HTTP ' + r.status);
    return tracks;
}

async function musicfabLookup(cleanUrl) {
    const r = await musicfabPost(cleanUrl);
    const json = parseJson(r.data);
    const metadata = json?.data?.metadata ?? json?.metadata;
    if (r.status >= 400 || !metadata?.download) {
        throw new Error('musicfab: ' + (typeof json?.error === 'string' ? json.error : 'Download URL not found'));
    }

    return {
        name: metadata.name,
        artist: metadata.artist,
        album: metadata.album,
        duration: metadata.duration,
        image: metadata.image,
        download: new URL(metadata.download, 'https://musicfab.io/').href,
        referer: musicfabReferer
    };
}

async function myspotyLookup(cleanUrl) {
    const referer = 'https://myspoty.app/';
    const r = await axios.get('https://myspoty.app/api.php', {
        params: { action: 'lookup', u: cleanUrl },
        headers: { 'Accept': 'application/json', 'User-Agent': browserUa },
        timeout: 60000,
        validateStatus: s => s < 600
    });

    const data = parseJson(r.data);
    if (r.status >= 400 || !data || data.error || !data.download) {
        throw new Error('myspoty: Download URL not found');
    }

    return {
        name: data.title,
        artist: data.artist,
        album: null,
        duration: null,
        image: data.cover,
        download: new URL(data.download, referer).href,
        referer
    };
}


async function youtubeFallbackSearch(query) {
    const yt = global.scraper?.youtube;
    if (!yt?.search) throw new Error('YouTube search is not available');
    const found = await yt.search(query);
    const videos = (found?.videos?.length ? found.videos : (found?.all || []).filter(v => v.type === 'video')).slice(0, 10);
    return videos.map(v => ({
        id: null,
        title: v.title || 'Unknown Title',
        artists: v.author?.name ? [v.author.name] : [],
        durationMs: null,
        duration: v.timestamp || '0:00',
        album: { name: null, cover: v.thumbnail || null },
        url: v.url
    }));
}

async function ytdlpFallbackSearch(query) {
    const candidates = await searchCandidates(query, 8);
    return candidates.map(c => ({
        id: null,
        title: c.title || 'Unknown Title',
        artists: c.channel ? [c.channel] : [],
        durationMs: null,
        duration: '0:00',
        album: { name: null, cover: null },
        url: 'https://www.youtube.com/watch?v=' + c.id
    }));
}

// The Spotify search API is unreliable (it answers 502 for long stretches), and
// the YouTube scraper can come back empty too. Try both before giving up.
async function fallbackSearchResults(query) {
    try {
        const viaScraper = await youtubeFallbackSearch(query);
        if (viaScraper.length) return viaScraper;
    } catch {}
    try {
        return await ytdlpFallbackSearch(query);
    } catch {
        return [];
    }
}

async function ytdlpTrackDownload(title, artist, thumbnail, videoUrl) {
    const query = [title, artist].filter(Boolean).join(' ');
    let url = videoUrl;
    if (!url) {
        // Let yt-dlp run the YouTube search itself: one process, no extra HTTP client.
        try {
            const results = await youtubeFallbackSearch(query + ' audio');
            url = results[0]?.url;
        } catch {}
        if (!url) url = 'ytsearch1:' + query + ' audio';
    }
    if (!url) throw new Error('No YouTube match for ' + query);
    let file;
    try {
        file = await ytdlpDownload('audio', url);
    } catch (first) {
        // Some uploads (label/VEVO ones especially) demand a signed-in session.
        // Search several ways, prefer ordinary uploads, and take the first that downloads.
        const variants = [
            `${title} ${artist} audio`.trim(),
            `${artist} ${title} audio`.trim(),
            `${title} song`.trim(),
            `${title} lyrics`.trim(),
            `${title}`.trim()
        ];
        const seen = new Set();
        const pool = [];
        for (const variant of variants) {
            if (!variant) continue;
            for (const candidate of await searchCandidates(variant, 6)) {
                if (seen.has(candidate.id)) continue;
                seen.add(candidate.id);
                pool.push(candidate);
            }
            if (pool.length >= 12) break;
        }
        const ordered = rankCandidates(pool).slice(0, 8);
        console.log(`[spotify] trying ${ordered.length} YouTube candidates for "${query}"`);
        let done = false;
        for (const candidate of ordered) {
            try {
                file = await ytdlpDownload('audio', 'https://www.youtube.com/watch?v=' + candidate.id);
                console.log(`[spotify] picked ${candidate.id} "${candidate.title}" (${candidate.channel})`);
                done = true;
                break;
            } catch (error) {
                console.log(`[spotify] skipped ${candidate.id} "${candidate.title}" (${candidate.channel}): ${String(error.message).slice(0, 120)}`);
            }
        }
        if (!done) throw first;
    }
    return {
        metadata: { name: title, artist: artist || null, album: null, cover: thumbnail || null },
        links: { mp3: file.buffer, cover: thumbnail || null }
    };
}

const searchCache = new Map();
const pendingSearches = new Map();
const searchCacheTtl = 30_000;
const searchCacheMax = 200;

function pruneSearchCache() {
    const now = Date.now();
    for (const [key, entry] of searchCache) {
        if (now >= entry.expiresAt) searchCache.delete(key);
    }
    while (searchCache.size > searchCacheMax) searchCache.delete(searchCache.keys().next().value);
}

async function searchSpotify(query) {
    const normalizedQuery = String(query || "").trim();

    if (!normalizedQuery) {
        return { success: false, message: "Search query must not be empty" };
    }

    const cacheKey = normalizedQuery.toLowerCase();
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.result;
    }

    if (pendingSearches.has(cacheKey)) {
        return pendingSearches.get(cacheKey);
    }

    const searchPromise = (async () => {
        try {
            const results = (await musicfabSearch(normalizedQuery)).map(t => ({
                id: t.id || null,
                title: t.title || 'Unknown Title',
                artists: t.artist ? [t.artist] : [],
                durationMs: t.durationMs ?? null,
                duration: t.duration || '0:00',
                album: {
                    name: t.album || null,
                    cover: t.cover || null
                }
            })).filter(v => v.title && v.title !== 'Unknown Title');

            // The Spotify search service returns nothing often enough that an
            // empty answer should fall back to YouTube instead of a dead end.
            if (!results.length && ytdlpReady()) {
                const fallback = await fallbackSearchResults(normalizedQuery);
                if (fallback.length) {
                    const result = { success: true, total: fallback.length, results: fallback };
                    searchCache.set(cacheKey, { result, expiresAt: Date.now() + searchCacheTtl });
                    return result;
                }
            }

            const result = {
                success: results.length > 0,
                total: results.length,
                results,
                message: results.length ? undefined : 'No results found'
            };

            pruneSearchCache();
            searchCache.set(cacheKey, {
                result,
                expiresAt: Date.now() + searchCacheTtl
            });

            return result;
        } catch (error) {
            if (ytdlpReady()) {
                const results = await fallbackSearchResults(normalizedQuery);
                if (results.length) {
                    return { success: true, total: results.length, results };
                }
            }
            return {
                success: false,
                message: error.message || "Failed to search for songs"
            };
        } finally {
            pendingSearches.delete(cacheKey);
        }
    })();

    pendingSearches.set(cacheKey, searchPromise);
    return searchPromise;
}

async function spotifyDownloadByTrack(title, artist, album, thumbnail, id) {
    let trackId = id;
    if (!trackId) {
        try {
            trackId = (await musicfabSearch(title + (artist ? ' ' + artist : '')))[0]?.id;
        } catch (error) {
            if (ytdlpReady()) return ytdlpTrackDownload(title, artist, thumbnail, null);
            throw error;
        }
    }
    if (!trackId) {
        if (ytdlpReady()) return ytdlpTrackDownload(title, artist, thumbnail, null);
        throw new Error('No results on Spotify');
    }

    const audio = await spotifyDownloadByUrl('https://open.spotify.com/track/' + trackId);

    return {
        metadata: {
            name: title,
            artist: artist || null,
            album: album || null,
            cover: thumbnail || audio.metadata.cover
        },
        links: {
            mp3: audio.links.mp3,
            cover: thumbnail || audio.links.cover
        }
    };
}

async function spotifyOembed(spotifyUrl) {
    try {
        const res = await axios.get('https://open.spotify.com/oembed?url=' + encodeURIComponent(spotifyUrl), { timeout: 8000 });
        const data = res.data || {};
        const title = String(data.title || '').trim();
        if (!title) return null;
        return { title, artist: data.author_name ? String(data.author_name).trim() : null, thumbnail: data.thumbnail_url || null };
    } catch {
        return null;
    }
}

async function spotifyDownloadByUrl(spotifyUrl) {
    const cleanUrl = String(spotifyUrl || '').split('?')[0];

    let metadata;
    try {
        metadata = await Promise.any([musicfabLookup(cleanUrl), myspotyLookup(cleanUrl)]);
    } catch (e) {
        // No metadata service answered: read the public oEmbed title and let
        // yt-dlp find the audio on YouTube, so a Spotify link still works.
        const info = await spotifyOembed(cleanUrl);
        if (ytdlpReady() && info) return ytdlpTrackDownload(info.title, info.artist, info.thumbnail, null);
        throw new Error(e.errors.reduce((acc, x, i) => i ? acc + ' | ' + x.message : x.message, ''));
    }

    const audio = await axios.get(metadata.download, {
        headers: { 'Accept': '*/*', 'Referer': metadata.referer, 'User-Agent': browserUa },
        responseType: 'arraybuffer',
        timeout: 120000
    });

    const buffer = Buffer.from(audio.data);
    const contentType = String(audio.headers?.['content-type'] || '');
    if (!buffer.length || /^(text\/|application\/(json|xml))/i.test(contentType)) {
        throw new Error('Audio download returned no valid data');
    }

    return {
        metadata: {
            name: metadata.name || 'Unknown Title',
            artist: metadata.artist || null,
            album: metadata.album || null,
            duration: metadata.duration || null,
            cover: metadata.image || null
        },
        links: {
            mp3: buffer,
            cover: metadata.image || null
        }
    };
}

async function downloadCover(url) {
    return axios.get(url, { responseType: 'arraybuffer' })
}

export { searchSpotify, spotifyDownloadByTrack, spotifyDownloadByUrl, downloadCover }
