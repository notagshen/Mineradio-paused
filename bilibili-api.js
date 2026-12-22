'use strict';
// ====================================================================
//  Bilibili (哔哩哔哩) audio source for Mineradio (fork addition)
//  Ported from Listen1's bilibili provider (GPL-3.0):
//  - track id: bitrack_v_<bvid> (music videos / video songs)
//  - playurl: /x/web-interface/view (cid) -> /x/player/playurl (DASH audio)
//  - search : /x/web-interface/search/type?search_type=video
//  No login/cookie is required for public 320kbps-max AAC audio streams.
// ====================================================================

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BILI_HEADERS = { 'User-Agent': BILI_UA, 'Referer': 'https://www.bilibili.com/' };
const BILI_SEARCH_HEADERS = { 'User-Agent': BILI_UA, 'Referer': 'https://search.bilibili.com/' };
const BILI_VIEW_TTL_MS = 10 * 60 * 1000;
const BILI_PLAYURL_TTL_MS = 90 * 1000;
const biliViewCache = new Map();
const biliPlayurlCache = new Map();

async function biliFetchJson(targetUrl, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 9000);
  try {
    const resp = await fetch(targetUrl, { headers: headers || BILI_HEADERS, signal: controller.signal });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (!resp.ok) {
      const err = new Error('BILIBILI_HTTP_' + resp.status);
      err.status = resp.status;
      throw err;
    }
    if (!json) throw new Error('BILIBILI_INVALID_RESPONSE');
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function biliHtmlDecode(value) {
  return String(value == null ? '' : value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function biliCleanText(value) {
  return biliHtmlDecode(String(value == null ? '' : value).replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractBilibiliBvid(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  const match = /(BV[0-9A-Za-z]{10})/.exec(text);
  return match ? match[1] : '';
}

function normalizeBilibiliCover(pic) {
  let cover = String(pic == null ? '' : pic).trim();
  if (!cover) return '';
  if (cover.indexOf('//') === 0) cover = 'https:' + cover;
  if (/^http:\/\//i.test(cover)) cover = cover.replace(/^http:\/\//i, 'https://');
  return cover;
}

function parseBilibiliDurationSeconds(value) {
  if (typeof value === 'number' && isFinite(value)) return Math.max(0, Math.round(value));
  const text = String(value == null ? '' : value).trim();
  if (!text) return 0;
  const parts = text.split(':').map((part) => parseInt(part, 10));
  if (parts.some((part) => !isFinite(part) || part < 0)) return 0;
  return parts.reduce((acc, part) => acc * 60 + part, 0);
}

async function fetchBilibiliView(bvid) {
  const now = Date.now();
  const cached = biliViewCache.get(bvid);
  if (cached && now - cached.at < BILI_VIEW_TTL_MS) return cached.data;
  const json = await biliFetchJson('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid));
  if (!json || json.code !== 0 || !json.data) {
    throw new Error((json && json.message) || 'BILIBILI_VIEW_FAILED');
  }
  const data = json.data;
  const pages = Array.isArray(data.pages) ? data.pages : [];
  const view = {
    bvid: data.bvid || bvid,
    cid: Number(data.cid) || (pages[0] && Number(pages[0].cid)) || 0,
    aid: Number(data.aid) || 0,
    title: biliCleanText(data.title) || ('BV' + bvid),
    owner: biliCleanText(data.owner && data.owner.name) || '哔哩哔哩',
    ownerMid: data.owner && data.owner.mid ? String(data.owner.mid) : '',
    cover: normalizeBilibiliCover(data.pic),
    duration: Number(data.duration) || 0,
    pages: pages.map((page) => ({
      cid: Number(page.cid) || 0,
      page: Number(page.page) || 0,
      part: biliCleanText(page.part) || '',
      duration: Number(page.duration) || 0,
    })),
  };
  biliViewCache.set(bvid, { at: now, data: view });
  if (biliViewCache.size > 400) {
    const oldestKey = biliViewCache.keys().next().value;
    biliViewCache.delete(oldestKey);
  }
  return view;
}

function pickBilibiliAudioStream(audios, quality) {
  const list = (Array.isArray(audios) ? audios : [])
    .filter((item) => item && (item.baseUrl || item.base_url))
    .map((item) => ({
      url: item.baseUrl || item.base_url,
      bandwidth: Number(item.bandwidth) || 0,
      mimeType: item.mimeType || item.mime_type || 'audio/mp4',
      codecs: item.codecs || '',
      id: Number(item.id) || 0,
    }))
    .sort((a, b) => b.bandwidth - a.bandwidth);
  if (!list.length) return null;
  const requested = String(quality || '').toLowerCase();
  if (requested === 'standard' || requested === 'low' || requested === 'std') {
    return { stream: list[list.length - 1], level: 'standard' };
  }
  if (requested === 'exhigh' || requested === 'medium' || requested === 'high' || requested === 'hq') {
    return { stream: list[Math.min(1, list.length - 1)], level: 'exhigh' };
  }
  return { stream: list[0], level: 'hires' };
}

async function fetchBilibiliPlayurl(bvid, cid, quality) {
  const cacheKey = bvid + ':' + cid + ':' + String(quality || '').toLowerCase();
  const now = Date.now();
  const cached = biliPlayurlCache.get(cacheKey);
  if (cached && now - cached.at < BILI_PLAYURL_TTL_MS) return cached.data;
  const query = 'bvid=' + encodeURIComponent(bvid) +
    '&cid=' + encodeURIComponent(String(cid)) +
    '&fnval=16&fnver=0&fourk=1&qn=80';
  let json = await biliFetchJson('https://api.bilibili.com/x/player/playurl?' + query);
  if (!json || json.code !== 0 || !json.data) {
    // One retry without qn/fourk for old/odd videos.
    json = await biliFetchJson('https://api.bilibili.com/x/player/playurl?fnval=16&bvid=' + encodeURIComponent(bvid) + '&cid=' + encodeURIComponent(String(cid)));
  }
  if (!json || json.code !== 0 || !json.data) {
    throw new Error((json && json.message) || 'BILIBILI_PLAYURL_FAILED');
  }
  const data = json.data;
  if (data.dash && Array.isArray(data.dash.audio) && data.dash.audio.length) {
    const picked = pickBilibiliAudioStream(data.dash.audio, quality);
    if (picked) {
      const result = {
        url: picked.stream.url,
        level: picked.level,
        br: picked.stream.bandwidth,
        mimeType: picked.stream.mimeType,
        codecs: picked.stream.codecs,
        expireAt: now + BILI_PLAYURL_TTL_MS,
      };
      biliPlayurlCache.set(cacheKey, { at: now, data: result });
      if (biliPlayurlCache.size > 300) {
        const oldestKey = biliPlayurlCache.keys().next().value;
        biliPlayurlCache.delete(oldestKey);
      }
      return result;
    }
  }
  const durl = data.durl && data.durl[0] && data.durl[0].url;
  if (durl) {
    const result = { url: durl, level: 'standard', br: 0, mimeType: 'video/mp4', codecs: '', expireAt: now + BILI_PLAYURL_TTL_MS };
    biliPlayurlCache.set(cacheKey, { at: now, data: result });
    return result;
  }
  throw new Error('BILIBILI_NO_AUDIO_STREAM');
}

async function handleBilibiliSongUrl(opts) {
  opts = opts || {};
  const bvid = extractBilibiliBvid(opts.bvid || opts.id || '');
  if (!bvid) {
    return { provider: 'bilibili', source: 'bilibili', url: '', playable: false, error: 'Missing bilibili bvid', message: '缺少 B 站视频编号（BV 号）' };
  }
  const view = await fetchBilibiliView(bvid);
  let cid = Number(opts.cid) || 0;
  if (!cid) cid = view.cid || (view.pages[0] && view.pages[0].cid) || 0;
  if (!cid) throw new Error('BILIBILI_CID_MISSING');
  const picked = await fetchBilibiliPlayurl(bvid, cid, opts.quality || '');
  return {
    provider: 'bilibili',
    source: 'bilibili',
    playable: true,
    url: picked.url,
    level: picked.level,
    br: picked.br,
    mimeType: picked.mimeType,
    codecs: picked.codecs,
    bvid: bvid,
    cid: cid,
    name: view.title,
    artist: view.owner,
    cover: view.cover,
    duration: view.duration * 1000,
    loggedIn: false,
    trial: false,
  };
}

async function bilibiliSearchRequest(keyword, page, pageSize) {
  const base = 'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' +
    encodeURIComponent(keyword) + '&page=' + encodeURIComponent(String(page)) +
    '&page_size=' + encodeURIComponent(String(pageSize));
  let json = null;
  try {
    json = await biliFetchJson(base, BILI_SEARCH_HEADERS);
  } catch (err) {
    json = null;
  }
  if (!json || json.code !== 0) {
    // Retry with a synthetic buvid3 cookie (helps with anonymous risk control, -412).
    const cookie = 'buvid3=' + randomBilibiliBuvid();
    json = await biliFetchJson(base, Object.assign({}, BILI_SEARCH_HEADERS, { Cookie: cookie }));
  }
  return json;
}

function randomBilibiliBuvid() {
  const hex = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0').toUpperCase();
  return hex() + '-' + hex() + '-' + hex() + '-' + hex() + 'infoc';
}

async function handleBilibiliSearch(keywords, limit, offset) {
  const kw = String(keywords == null ? '' : keywords).trim();
  const size = Math.max(4, Math.min(20, parseInt(limit, 10) || 12));
  const start = Math.max(0, parseInt(offset, 10) || 0);
  if (!kw) {
    return { provider: 'bilibili', songs: [], total: 0, limit: size, offset: start, nextOffset: start, hasMore: false };
  }
  const page = Math.floor(start / size) + 1;
  const json = await bilibiliSearchRequest(kw, page, size);
  if (!json || json.code !== 0 || !json.data) {
    const msg = (json && json.message) || 'BILIBILI_SEARCH_FAILED';
    const err = new Error(msg);
    err.code = json && json.code;
    throw err;
  }
  const rawList = Array.isArray(json.data.result) ? json.data.result : [];
  const songs = rawList
    .filter((item) => item && extractBilibiliBvid(item.bvid))
    .map((item) => {
      const bvid = extractBilibiliBvid(item.bvid);
      const author = biliCleanText(item.author) || '哔哩哔哩';
      return {
        provider: 'bilibili',
        source: 'bilibili',
        type: 'song',
        id: 'bitrack_v_' + bvid,
        bvid: bvid,
        name: biliCleanText(item.title) || ('BV' + bvid),
        artist: author,
        artistId: item.mid ? String(item.mid) : '',
        album: '',
        cover: normalizeBilibiliCover(item.pic),
        duration: parseBilibiliDurationSeconds(item.duration) * 1000,
        playCount: Number(item.play) || 0,
        playable: true,
      };
    });
  const total = Math.max(0, Number(json.data.numResults) || 0);
  const numPages = Math.max(1, Number(json.data.numPages) || 1);
  // Advance by the raw page size so filtered/ad results never stall pagination.
  const nextOffset = start + Math.max(songs.length, rawList.length || size);
  const hasMore = songs.length > 0 && page < numPages && nextOffset < total;
  return {
    provider: 'bilibili',
    songs: songs,
    total: total,
    limit: size,
    offset: start,
    nextOffset: nextOffset,
    hasMore: hasMore,
  };
}

function handleBilibiliLyric() {
  return { provider: 'bilibili', lyric: '', tlyric: '', error: '' };
}

function isBilibiliAudioUrl(audioUrl) {
  const text = String(audioUrl || '').toLowerCase();
  return /\.(bilivideo\.com|bilivideo\.cn|hdslb\.com|bilibili\.com)(:|\/|$)/.test(text) || text.indexOf('bilivideo') >= 0;
}

module.exports = {
  BILI_UA,
  extractBilibiliBvid,
  fetchBilibiliView,
  handleBilibiliSongUrl,
  handleBilibiliSearch,
  handleBilibiliLyric,
  isBilibiliAudioUrl,
};