import express from 'express';
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import { promises as fsp } from 'fs';

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || 'https://github.com/dtinth/QuotePilot';

// Log file setup
const logDir = process.env.WEBHOOK_LOG_DIR || 'data';
const logFile = path.join(logDir, 'webhooks.jsonl');
const messagesFile = path.join(logDir, 'messages.txt');

async function ensureLogFiles() {
  await fsp.mkdir(logDir, { recursive: true });
  for (const filePath of [logFile, messagesFile]) {
    try {
      await fsp.access(filePath);
    } catch {
      await fsp.writeFile(filePath, '', 'utf8');
    }
  }
}

async function logWebhookToFile(req) {
  try {
    await fsp.mkdir(logDir, { recursive: true });
    const record = {
      ts: new Date().toISOString(),
      headers: {
        'x-hub-signature-256': req.get('x-hub-signature-256') || null,
        'user-agent': req.get('user-agent') || null,
        'x-request-id': req.get('x-request-id') || null
      },
      query: req.query || {},
      body: req.body || {}
    };
    await fsp.appendFile(logFile, JSON.stringify(record) + '\n');
  } catch (err) {
    console.error('Failed to write webhook log:', err);
  }
}

async function logPlainMessage(senderId, text) {
  try {
    await fsp.mkdir(logDir, { recursive: true });
    const sanitized = String(text || '').replace(/\r?\n/g, ' ').trim();
    const line = `${new Date().toISOString()}\t${senderId || ''}\t${sanitized}\n`;
    await fsp.appendFile(messagesFile, line, 'utf8');
  } catch (err) {
    console.error('Failed to write message log:', err);
  }
}

// Capture raw body for signature verification
app.use('/webhook', express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Health
app.get('/', (_req, res) => res.send('OK'));

// Static assets
app.use(express.static(path.join(process.cwd(), 'public')));

// Privacy page
app.get('/privacy', (_req, res) => {
  res.sendFile(path.join(process.cwd(), 'public', 'privacy.html'));
});

// -------- Inspect helpers (lightweight) --------
const isFacebook = (u) => {
  try { return /(^|\.)facebook\.com$/i.test(new URL(u).hostname); } catch { return false; }
};

function stripFacebookShareParams(u) {
  try {
    const url = new URL(u);
    if (/facebook\.com$/i.test(url.hostname) && /^\/share\//.test(url.pathname)) {
      url.search = '';
      return url.toString();
    }
  } catch {}
  return u;
}

async function resolveUrlFollow(u) {
  const r = await fetch(u, { redirect: 'follow' });
  return { finalUrl: r.url, contentType: r.headers.get('content-type') || '' };
}

async function fetchHtmlOg(u) {
  const r = await fetch(u, { redirect: 'follow' });
  const html = await r.text();
  const grab = (p) => (html.match(new RegExp(`<meta[^>]+property=["']${p}["'][^>]+content=["']([^"']+)["']`, 'i'))||[])[1]
                 || (html.match(new RegExp(`<meta[^>]+name=["']${p}["'][^>]+content=["']([^"']+)["']`, 'i'))||[])[1];
  return { htmlLength: html.length, og: { title: grab('og:title')||'', desc: grab('og:description')||'', image: grab('og:image')||'' }, finalUrl: r.url };
}

async function ocrImageTextViaOpenAI(imageUrl) {
  const apiKey = process.env.OPENROUTER_API_KEY || '';
  if (!apiKey) return '';
  if (!imageUrl) return '';

  async function callVision(contentBlock) {
    const body = {
      model: process.env.OCR_MODEL || 'gpt-4o',
      temperature: 0,
      messages: [
        {
          role: 'system',
          content:
            'You are an OCR + quote restyling engine for Thai/English images. GOAL: return ONLY the main quote rewritten cleanly using the same words/meaning. STRICT RULES:\n- Remove watermarks, credits, usernames/@handles, page/app names, logos, emojis, URLs, phone numbers, reaction counts, timestamps, and decorative text.\n- Hashtags: KEEP a single meaningful hashtag if it is part of the sentence or the key phrase (e.g., "#มันมีจริงหรอ"). REMOVE hashtag lists (multiple in a row) and any tag used as a credit or footer.\n- Correct OCR mistakes and spacing. Normalize Thai diacritics/tone-mark order and remove zero-width characters. Add minimal punctuation if obviously missing for readability.\n- Formatting: reconstruct into continuous prose first, then split into 1–3 natural lines, each short and easy to read (Thai ~12–30 chars; English ~5–12 words). Use a SINGLE newline between lines. Trim and collapse spaces.\n- Do NOT add new ideas, quotes, brackets, dashes, or commentary. Prefer Thai if present; otherwise return English.\n- If no readable quote, return an empty string.',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Steps: 1) Read the text from image. 2) Remove watermarks/credits/@handles/URLs/phones/logos. 3) Reconstruct broken lines into continuous sentence using the original words/meaning. 4) Fix typos and spacing; normalize Thai diacritics; add minimal punctuation if missing. 5) Reflow to 1–3 lines with a single \n between lines. 6) Keep only one meaningful hashtag if integral; drop tag lists. Output final clean text only. If unreadable, return empty string.' },
            contentBlock,
          ],
        },
      ],
    };
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': APP_URL,
        'X-Title': 'QuotePilot',
      },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!r || !r.ok) return '';
    const j = await r.json().catch(() => ({}));
    return (j?.choices?.[0]?.message?.content || '').trim();
  }

  // Pass 1: URL with high detail hint
  let text = await callVision({ type: 'image_url', image_url: { url: imageUrl, detail: 'high' } });
  if (text) return text;

  // Pass 2: Download bytes and send as data URL (บางกรณี URL ภายนอกอ่านไม่ได้)
  try {
    const imgRes = await fetch(imageUrl).catch(() => null);
    if (imgRes && imgRes.ok) {
      const buf = await imgRes.arrayBuffer();
      const ct = imgRes.headers.get('content-type') || 'image/jpeg';
      const b64 = Buffer.from(buf).toString('base64');
      const dataUrl = `data:${ct};base64,${b64}`;
      text = await callVision({ type: 'image_url', image_url: { url: dataUrl, detail: 'high' } });
      if (text) return text;
    }
  } catch {}

  return '';
}

function parseFbIdsFromUrlSimple(u) {
  try {
    const url = new URL(u);
    const q = url.search;
    const m1 = q.match(/(?:^|[?&])story_fbid=(\d+).*?[?&]id=(\d+)/);
    if (m1) return { postId: m1[1], pageId: m1[2] };
    const m2 = url.pathname.match(/^\/([^/?]+)\/posts\/(\d+)/);
    if (m2) return { pageUsername: m2[1], postId: m2[2] };
    // Support slugged: /{username}/posts/{slug}/{postId}
    const m2b = url.pathname.match(/^\/([^/?]+)\/posts\/[^/]+\/(\d+)/);
    if (m2b) return { pageUsername: m2b[1], postId: m2b[2] };
    const m3 = url.pathname.match(/^\/groups\/(\d+)\/(?:permalink|posts)\/(\d+)/);
    if (m3) return { groupId: m3[1], postId: m3[2] };
    const m4 = url.pathname.match(/^\/permalink\/(\d+)/);
    if (m4) return { postId: m4[1] };
    // share/p/{short} → ต้อง resolve ต่อ
    return {};
  } catch { return {}; }
}

async function fbGetPageIdByUsername(username, token) {
  const r = await fetch(`https://graph.facebook.com/v23.0/${username}?fields=id&access_token=${encodeURIComponent(token)}`);
  const j = await r.json().catch(()=>({}));
  return j.id;
}

async function fbGetPostByComposedId(composedId, token) {
  const fields = 'message,permalink_url,created_time,from{name,id},attachments{media_type,media,url,subattachments}';
  const r = await fetch(`https://graph.facebook.com/v23.0/${composedId}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(token)}`);
  return await r.json();
}

async function fbResolveUrlToObject(u, token) {
  const params = new URLSearchParams({
    id: u,
    fields: 'og_object{id,type},id,canonical_url',
    access_token: token
  });
  const r = await fetch(`https://graph.facebook.com/v23.0/?${params.toString()}`);
  return await r.json();
}

function collectImageUrlsFromAttachments(attachmentsJson) {
  const urls = [];
  if (!attachmentsJson || !attachmentsJson.data) return urls;
  const stack = [...attachmentsJson.data];
  while (stack.length > 0) {
    const a = stack.shift();
    const mediaImage = a && a.media && a.media.image && a.media.image.src;
    if (mediaImage) urls.push(mediaImage);
    // subattachments (albums / multi-photos)
    if (a && a.subattachments && Array.isArray(a.subattachments.data)) {
      for (const sub of a.subattachments.data) stack.push(sub);
    }
  }
  return urls;
}

async function deriveReplyForUrl(inputUrl, fbToken) {
  try {
    const normalizedInput = stripFacebookShareParams(inputUrl);
    let { finalUrl, contentType } = await resolveUrlFollow(normalizedInput);
    // If direct image URL
    if ((contentType || '').toLowerCase().startsWith('image/')) {
      return { text: finalUrl, extras: { images: [finalUrl] } };
    }

    if (isFacebook(finalUrl) && fbToken) {
      // Try to read canonical from Link header by following redirects once more
      try {
        const r2 = await fetch(normalizedInput, { redirect: 'follow', headers: buildBrowserHeaders() });
        const link = r2.headers.get('link') || '';
        const canonical = getCanonicalFromLinkHeader(link);
        if (canonical) finalUrl = canonical;
        else if (r2.url) finalUrl = r2.url;
      } catch {}

      // Special-case: photo.php?fbid=... → fetch photo directly
      try {
        const u = new URL(finalUrl);
        if (/\/photo\.php$/i.test(u.pathname)) {
          const fbid = u.searchParams.get('fbid');
          if (fbid) {
            const pr = await fetch(`https://graph.facebook.com/v23.0/${fbid}?fields=images,from{id},link&access_token=${encodeURIComponent(fbToken)}`);
            const pj = await pr.json().catch(() => ({}));
            const images = Array.isArray(pj.images) ? pj.images : [];
            if (images.length > 0 && images[0] && images[0].source) {
              return { text: images[0].source, extras: { images: images.map((x)=>x.source).filter(Boolean), pageId: pj.from && pj.from.id ? pj.from.id : null, photoId: fbid } };
            }
          }
        }
      } catch {}

      const ids = parseFbIdsFromUrlSimple(finalUrl);
      let composedId = '';
      if (ids.pageId && ids.postId) composedId = `${ids.pageId}_${ids.postId}`;
      else if (ids.pageUsername && ids.postId) {
        const pageId = await fbGetPageIdByUsername(ids.pageUsername, fbToken).catch(() => null);
        if (pageId) composedId = `${pageId}_${ids.postId}`;
      } else if (ids.postId) {
        composedId = ids.postId; // best-effort
      }

      if (!composedId) {
        // Try Graph URL lookup if we couldn't parse ids directly
        const lookup = await fbResolveUrlToObject(finalUrl, fbToken).catch(() => null);
        const canonical = lookup?.canonical_url || lookup?.og_object?.url || '';
        const p = canonical ? parseFbIdsFromUrlSimple(canonical) : {};
        if (p.pageId && p.postId) composedId = `${p.pageId}_${p.postId}`;
        else if (p.postId) composedId = p.postId;
      }

      if (composedId) {
        const pj = await fbGetPostByComposedId(composedId, fbToken).catch(() => ({}));
        const imgs = collectImageUrlsFromAttachments(pj.attachments || {});
        if (imgs.length > 0) return { text: imgs[0], extras: { images: imgs } };
        if (pj && typeof pj.message === 'string' && pj.message.trim()) return { text: pj.message.trim() };
        if (pj && typeof pj.story === 'string' && pj.story.trim()) return { text: pj.story.trim() };
      }
    }

    // Fallback: OG metadata
    const og = await fetchHtmlOg(finalUrl).catch(() => null);
    if (og && og.og) {
      if (og.og.image) return { text: og.og.image, extras: { images: [og.og.image] } };
      if (og.og.title || og.og.desc) return { text: [og.og.title, og.og.desc].filter(Boolean).join(' - ') };
    }
  } catch (e) {
    // ignore and return null
  }
  // Last resort: never stay silent
  return { text: stripFacebookShareParams(inputUrl) };
}

// GET /inspect?url=...
app.get('/inspect', async (req, res) => {
  try {
    const url = String(req.query.url || '');
    if (!url) return res.status(400).json({ error: 'missing url' });

    const fbToken = String(req.query.fb_token || process.env.FB_USER_ACCESS_TOKEN || '');
    const { finalUrl, contentType } = await resolveUrlFollow(stripFacebookShareParams(url));

    let result = { sourceUrl: finalUrl, contentType };

    if (isFacebook(finalUrl) && fbToken) {
      const ids = parseFbIdsFromUrlSimple(finalUrl);
      let composedId = '';
      if (ids.pageId && ids.postId) composedId = `${ids.pageId}_${ids.postId}`;
      else if (ids.pageUsername && ids.postId) {
        const pageId = await fbGetPageIdByUsername(ids.pageUsername, fbToken).catch(()=>null);
        if (pageId) composedId = `${pageId}_${ids.postId}`;
      } else if (ids.postId) {
        composedId = ids.postId; // best-effort
      }

      if (composedId) {
        const pj = await fbGetPostByComposedId(composedId, fbToken);
        result = { ...result, facebook: { composedId, raw: pj }, message: pj.message || '' };
        return res.json(result);
      } else {
        // Try resolving share/p/... via Graph URL lookup
        const lookup = await fbResolveUrlToObject(finalUrl, fbToken).catch(()=>null);
        if (lookup && !lookup.error) {
          result = { ...result, facebook: { lookup } };
          return res.json(result);
        }
      }
    }

    // Fallback: OG
    if (!result.facebook) {
      if (contentType.startsWith('image/')) {
        return res.json({ ...result, og: { image: finalUrl }, note: 'image url detected' });
      }
      const og = await fetchHtmlOg(finalUrl).catch(()=>null);
      return res.json({ ...result, og: og ? og.og : {} });
    }
  } catch (e) {
    console.error('inspect error', e);
    return res.status(500).json({ error: String(e) });
  }
});

// -------- Resolve redirects without fetching body (show chain) --------
// Simple in-memory cache with TTL
const idsCache = new Map(); // key: url string, value: { data, exp }
function cacheGet(key) {
  const v = idsCache.get(key);
  if (!v) return null;
  if (Date.now() > v.exp) { idsCache.delete(key); return null; }
  return v.data;
}
function cacheSet(key, data, ttlMs = 5 * 60 * 1000) {
  idsCache.set(key, { data, exp: Date.now() + ttlMs });
}

function buildBrowserHeaders() {
  return {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document'
  };
}

function withTimeout(promise, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return {
    exec: (url, init) => fetch(url, { ...init, signal: ctrl.signal }),
    done: () => clearTimeout(t)
  };
}

async function resolveWithChain(originalUrl, maxHops = 10) {
  let current = originalUrl;
  const chain = [];
  const tryOnce = async (urlToFetch) => {
    // Try HEAD first
    const headT = withTimeout(null, 2500);
    let r = await headT.exec(urlToFetch, { redirect: 'manual', method: 'HEAD', headers: buildBrowserHeaders() }).catch(() => null);
    headT.done();
    let status = r?.status ?? 0;
    let location = r?.headers?.get('location') || null;
    let contentType = r?.headers?.get('content-type') || '';
    // Fallback GET
    if (!(status >= 300 && status < 400 && location)) {
      const getT = withTimeout(null, 3000);
      r = await getT.exec(urlToFetch, { redirect: 'manual', method: 'GET', headers: buildBrowserHeaders() }).catch(() => null);
      getT.done();
      status = r?.status ?? status;
      location = r?.headers?.get('location') || location;
      contentType = r?.headers?.get('content-type') || contentType;
    }
    return { status, location, contentType };
  };

  const rewriteHost = (u, host) => {
    try { const x = new URL(u); x.host = host; return x.toString(); } catch { return u; }
  };

  for (let i = 0; i < maxHops; i += 1) {
    // Try current
    let { status, location, contentType } = await tryOnce(current);

    // If no redirect, try facebook host variants (www, m, mbasic)
    if (!(status >= 300 && status < 400 && location)) {
      try {
        const h = new URL(current).hostname;
        if (/facebook\.com$/i.test(h)) {
          const variants = ['www.facebook.com', 'm.facebook.com', 'mbasic.facebook.com'].filter(v => v !== h);
          for (const v of variants) {
            const alt = rewriteHost(current, v);
            const rAlt = await tryOnce(alt);
            if (rAlt.status >= 300 && rAlt.status < 400 && rAlt.location) {
              status = rAlt.status; location = rAlt.location; contentType = rAlt.contentType; break;
            }
          }
        }
      } catch {}
    }

    chain.push({ url: current, status, location: location || null, contentType });
    if (status >= 300 && status < 400 && location) {
      try {
        const next = new URL(location, current).toString();
        current = next;
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  const last = chain[chain.length - 1] || { url: current, status: 0, contentType: '' };
  return { chain, finalUrl: last.url, finalStatus: last.status, finalContentType: last.contentType };
}

// GET /resolve?url=...
app.get('/resolve', async (req, res) => {
  try {
    const url = String(req.query.url || '');
    if (!url) return res.status(400).json({ error: 'missing url' });
    if (String(req.query.follow || '') === '1') {
      const r = await fetch(url, { redirect: 'follow', method: 'GET', headers: buildBrowserHeaders() });
      return res.json({ originalUrl: url, finalUrl: r.url, finalStatus: r.status, finalContentType: r.headers.get('content-type') || '' });
    }
    const result = await resolveWithChain(url);
    return res.json({ originalUrl: url, ...result });
  } catch (e) {
    console.error('resolve error', e);
    return res.status(500).json({ error: String(e) });
  }
});

function parseStoryParams(u) {
  try {
    const url = new URL(u);
    const qs = url.searchParams;
    const postId = qs.get('story_fbid');
    const pageId = qs.get('id');
    if (postId) return { postId, pageId: pageId || null };
  } catch {}
  return {};
}

function extractPhotoId(u) {
  try {
    const url = new URL(u);
    if (/\/photo\.php$/i.test(url.pathname)) {
      const fbid = url.searchParams.get('fbid');
      if (fbid) return fbid;
    }
  } catch {}
  return '';
}

function getCanonicalFromLinkHeader(linkHeader) {
  if (!linkHeader) return '';
  // Example: <https://www.facebook.com/permalink.php/?story_fbid=...&id=...>; rel="canonical"
  const m = linkHeader.match(/<([^>]+)>;\s*rel=\"canonical\"/i);
  return m ? m[1] : '';
}

// 302 redirect resolver
app.get('/redirect', async (req, res) => {
  try {
    const url = stripFacebookShareParams(String(req.query.url || ''));
    if (!url) return res.sendStatus(400);
    const fbToken = String(req.query.fb_token || process.env.FB_USER_ACCESS_TOKEN || '');

    // 1) Try HEAD manual first
    let r1 = await fetch(url, { redirect: 'manual', method: 'HEAD', headers: buildBrowserHeaders() }).catch(() => null);
    let loc = r1?.headers?.get('location');
    if ((r1?.status ?? 0) >= 300 && (r1?.status ?? 0) < 400 && loc) {
      const absolute = new URL(loc, url).toString();
      return res.redirect(302, absolute);
    }

    // 1.5) Fallback GET manual
    r1 = await fetch(url, { redirect: 'manual', method: 'GET', headers: buildBrowserHeaders() }).catch(() => null);
    loc = r1?.headers?.get('location');
    if ((r1?.status ?? 0) >= 300 && (r1?.status ?? 0) < 400 && loc) {
      const absolute = new URL(loc, url).toString();
      return res.redirect(302, absolute);
    }

    // 2) Try follow to final and use Link: rel=canonical if present
    const r2 = await fetch(url, { redirect: 'follow', headers: buildBrowserHeaders() });
    const link = r2.headers.get('link') || '';
    const canonical = getCanonicalFromLinkHeader(link);
    if (canonical) return res.redirect(302, canonical);
    if (r2.url) return res.redirect(302, r2.url);

    // 3) Fallback: Graph lookup for canonical
    if (fbToken) {
      const lookup = await fbResolveUrlToObject(url, fbToken).catch(() => null);
      const can = lookup?.canonical_url || lookup?.og_object?.url || '';
      if (can) return res.redirect(302, can);
    }

    return res.sendStatus(400);
  } catch (e) {
    console.error('redirect error', e);
    return res.sendStatus(500);
  }
});

// (Removed) Headless resolve endpoint that required puppeteer

// GET /postid?url=... [&fb_token=...]
// Returns text/plain: <postId> (only the story_fbid)
app.get('/postid', async (req, res) => {
  try {
    const url = stripFacebookShareParams(String(req.query.url || ''));
    if (!url) return res.status(400).send('');
    const fbToken = String(req.query.fb_token || process.env.FB_USER_ACCESS_TOKEN || '');

    const cached = cacheGet(`postid:${url}:${fbToken ? 't' : 'n'}`);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=300');
      return res.type('text/plain').send(cached);
    }

    // 1) Try Graph lookup if token exists
    if (fbToken) {
      const lookup = await fbResolveUrlToObject(url, fbToken).catch(() => null);
      const canonical = lookup?.canonical_url || lookup?.og_object?.url || '';
      const p1 = parseStoryParams(canonical);
      if (p1.postId) { cacheSet(`postid:${url}:${fbToken ? 't' : 'n'}`, p1.postId); res.set('Cache-Control', 'public, max-age=300'); return res.type('text/plain').send(p1.postId); }
    }

    // 2) Try manual redirect hop
    const hop = await resolveWithChain(url);
    const withLoc = (hop.chain || []).find(h => Boolean(h.location));
    if (withLoc?.location) {
      const p2 = parseStoryParams(withLoc.location);
      if (p2.postId) { cacheSet(`postid:${url}:${fbToken ? 't' : 'n'}`, p2.postId); res.set('Cache-Control', 'public, max-age=300'); return res.type('text/plain').send(p2.postId); }
    }

    // 3) Try follow and parse final URL
    const followed = await fetch(url, { redirect: 'follow', headers: buildBrowserHeaders() }).catch(() => null);
    if (followed) {
      const p3 = parseStoryParams(followed.url || '');
      if (p3.postId) { cacheSet(`postid:${url}:${fbToken ? 't' : 'n'}`, p3.postId); res.set('Cache-Control', 'public, max-age=300'); return res.type('text/plain').send(p3.postId); }
    }

    res.set('Cache-Control', 'public, max-age=60');
    return res.status(404).send('');
  } catch (e) {
    console.error('postid error', e);
    return res.status(500).send('');
  }
});

// GET /fb/ids?url=... [&fb_token=...]
// Returns JSON { pageId, postId, photoId, composedId, canonical, detection }
app.get('/fb/ids', async (req, res) => {
  try {
    const inputUrl = stripFacebookShareParams(String(req.query.url || ''));
    if (!inputUrl) return res.status(400).json({ error: 'missing url' });
    const fbToken = String(req.query.fb_token || process.env.FB_USER_ACCESS_TOKEN || '');

    const cacheKey = `ids:${inputUrl}:${fbToken ? 't' : 'n'}`;
    const cached = cacheGet(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=300');
      return res.json(cached);
    }

    const respond = (pageId, postId, canonical, photoId, detection) => {
      const composedId = pageId && postId ? `${pageId}_${postId}` : null;
      const payload = {
        pageId: pageId || null,
        postId: postId || null,
        photoId: photoId || null,
        composedId,
        canonical: canonical || null,
        detection: detection || null
      };
      cacheSet(cacheKey, payload);
      res.set('Cache-Control', 'public, max-age=300');
      return res.json(payload);
    };

    // 0) Direct parse from provided URL
    const direct = parseStoryParams(inputUrl);
    if (direct.postId) return respond(direct.pageId, direct.postId, inputUrl, null, 'story_params');
    const directPhoto = extractPhotoId(inputUrl);
    if (directPhoto) {
      let pageId = null;
      if (fbToken) {
        const pr = await fetch(`https://graph.facebook.com/v23.0/${directPhoto}?fields=from{id}&access_token=${encodeURIComponent(fbToken)}`).catch(() => null);
        const pj = pr ? await pr.json().catch(() => ({})) : {};
        pageId = pj?.from?.id || null;
      }
      return respond(pageId, null, inputUrl, directPhoto, 'photo_direct');
    }

    // 1) Try manual redirect hop
    const hop = await resolveWithChain(inputUrl);
    const withLoc = (hop.chain || []).find(h => Boolean(h.location));
    if (withLoc?.location) {
      const p1 = parseStoryParams(withLoc.location);
      if (p1.postId) return respond(p1.pageId, p1.postId, withLoc.location, null, 'redirect_story');
      const ph1 = extractPhotoId(withLoc.location);
      if (ph1) {
        let pageId = null;
        if (fbToken) {
          const pr = await fetch(`https://graph.facebook.com/v23.0/${ph1}?fields=from{id}&access_token=${encodeURIComponent(fbToken)}`).catch(() => null);
          const pj = pr ? await pr.json().catch(() => ({})) : {};
          pageId = pj?.from?.id || null;
        }
        return respond(pageId, null, withLoc.location, ph1, 'redirect_photo');
      }
    }

    // 2) Try follow and parse final URL
    const followed = await fetch(inputUrl, { redirect: 'follow', headers: buildBrowserHeaders() }).catch(() => null);
    if (followed?.url) {
      const p2 = parseStoryParams(followed.url);
      if (p2.postId) return respond(p2.pageId, p2.postId, followed.url, null, 'follow_story');
      const ph2 = extractPhotoId(followed.url);
      if (ph2) {
        let pageId = null;
        if (fbToken) {
          const pr = await fetch(`https://graph.facebook.com/v23.0/${ph2}?fields=from{id}&access_token=${encodeURIComponent(fbToken)}`).catch(() => null);
          const pj = pr ? await pr.json().catch(() => ({})) : {};
          pageId = pj?.from?.id || null;
        }
        return respond(pageId, null, followed.url, ph2, 'follow_photo');
      }
    }

    // 3) Try Graph lookup canonical
    if (fbToken) {
      const lookup = await fbResolveUrlToObject(inputUrl, fbToken).catch(() => null);
      const canonical = lookup?.canonical_url || lookup?.og_object?.url || '';
      if (canonical) {
        const p3 = parseStoryParams(canonical);
        if (p3.postId) return respond(p3.pageId, p3.postId, canonical, null, 'graph_story');
        const ph3 = extractPhotoId(canonical);
        if (ph3) {
          let pageId = null;
          const pr = await fetch(`https://graph.facebook.com/v23.0/${ph3}?fields=from{id}&access_token=${encodeURIComponent(fbToken)}`).catch(() => null);
          const pj = pr ? await pr.json().catch(() => ({})) : {};
          pageId = pj?.from?.id || null;
          return respond(pageId, null, canonical, ph3, 'graph_photo');
        }
      }
      // Also try username/posts/{id}
      const ids = parseFbIdsFromUrlSimple(inputUrl);
      if (ids.pageUsername && ids.postId) {
        const pageId = await fbGetPageIdByUsername(ids.pageUsername, fbToken).catch(() => null);
        if (pageId) return respond(pageId, ids.postId, null, null, 'username_posts');
      }
    }

    res.set('Cache-Control', 'public, max-age=60');
    return res.status(404).json({ pageId: null, postId: null, photoId: null, composedId: null, canonical: null, detection: null });
  } catch (e) {
    console.error('fb/ids error', e);
    return res.status(500).json({ error: String(e) });
  }
});

// Debug: fetch recent webhook logs (requires DEBUG_TOKEN)
app.get('/debug/webhooks', async (req, res) => {
  try {
    const token = process.env.DEBUG_TOKEN || '';
    const openDebug = process.env.DEBUG_OPEN === '1';
    if (!openDebug && (!token || req.query.token !== token)) {
      return res.sendStatus(403);
    }
    const limit = Math.max(1, Math.min(1000, parseInt(String(req.query.limit || '50'), 10) || 50));
    let text = '';
    try {
      text = await fsp.readFile(logFile, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return res.json({ entries: [] });
      throw e;
    }
    const lines = text.split('\n').filter(Boolean);
    const slice = lines.slice(-limit);
    const entries = slice.map((l) => {
      try { return JSON.parse(l); } catch { return { parseError: true, raw: l }; }
    });
    return res.json({ entries });
  } catch (e) {
    console.error('debug webhooks error', e);
    return res.sendStatus(500);
  }
});

// Debug: fetch recent plain messages (requires DEBUG_TOKEN)
app.get('/debug/messages', async (req, res) => {
  try {
    const token = process.env.DEBUG_TOKEN || '';
    const openDebug = process.env.DEBUG_OPEN === '1';
    if (!openDebug && (!token || req.query.token !== token)) {
      return res.sendStatus(403);
    }
    const limit = Math.max(1, Math.min(1000, parseInt(String(req.query.limit || '50'), 10) || 50));
    let text = '';
    try {
      text = await fsp.readFile(messagesFile, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return res.json({ entries: [] });
      throw e;
    }
    const lines = text.split('\n').filter(Boolean);
    const slice = lines.slice(-limit);
    const entries = slice.map((l) => {
      const [ts, senderId, ...rest] = l.split('\t');
      const msg = (rest || []).join('\t');
      return { ts, senderId, text: msg };
    });
    return res.json({ entries });
  } catch (e) {
    console.error('debug messages error', e);
    return res.sendStatus(500);
  }
});

// GET: verification
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.FB_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

function verifySignature(req) {
  const appSecret = process.env.FB_APP_SECRET;
  if (process.env.SKIP_SIGNATURE === '1') return true;
  if (!appSecret) return true; // skip if not configured
  const signature = req.get('x-hub-signature-256');
  if (!signature || !signature.startsWith('sha256=')) return false;
  const expected = crypto
    .createHmac('sha256', appSecret)
    .update(req.rawBody)
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(signature.slice(7)), Buffer.from(expected));
}

async function callSendAPI(body) {
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!token) return { ok: false, error: 'missing page token' };
  const r = await fetch(`https://graph.facebook.com/v23.0/me/messages?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
}

// POST: events
app.post('/webhook', async (req, res) => {
  try {
    if (!verifySignature(req)) {
      console.error('Invalid webhook signature');
      return res.sendStatus(403);
    }

    const data = req.body;
    // Log raw payload
    console.log('Incoming webhook:', JSON.stringify(data));
    await logWebhookToFile(req);

    // Basic echo for messages
    if (data.object === 'page') {
      for (const entry of data.entry || []) {
        for (const event of entry.messaging || []) {
          const senderId = event.sender && event.sender.id;
          const isEcho = Boolean(event.message && event.message.is_echo);
          const messageText = event.message && event.message.text;
          const attachments = (event.message && event.message.attachments) || [];

          // Skip echoes to avoid loops
          if (isEcho) continue;

          if (senderId && messageText) {
            // Save plain user message to messages.txt
            await logPlainMessage(senderId, messageText);
          }

          // Save attachment info as a message line
          if (senderId && attachments.length > 0) {
            for (const att of attachments) {
              const type = att.type || 'attachment';
              const url = att.payload && att.payload.url ? att.payload.url : '';
              await logPlainMessage(senderId, `[${type}] ${url}`.trim());
            }

            // If user sent an image directly, OCR it and reply with extracted text
            const imageAtt = attachments.find((a) => (a && (a.type === 'image' || (a.payload && /\.\w+$/.test(String(a.payload.url || ''))))));
            if (imageAtt && imageAtt.payload && imageAtt.payload.url) {
              const imgUrl = imageAtt.payload.url;
              const ocrText = await ocrImageTextViaOpenAI(imgUrl);
              const replyText = (ocrText && ocrText.trim()) ? ocrText.trim().slice(0, 2000) : 'ไม่พบข้อความในภาพ';
              await callSendAPI({
                recipient: { id: senderId },
                message: { text: replyText }
              });
            }
          }

          // URL-aware reply: if user sends a URL
          const containsUrl = Boolean(String(messageText || '').match(/https?:\/\/\S+/i));
          let urlHandled = false;
          if (senderId && messageText && containsUrl) {
            const m = String(messageText).match(/https?:\/\/\S+/i);
            const url = m ? m[0] : '';
            if (url) {
              const fbToken = process.env.FB_USER_ACCESS_TOKEN || process.env.FB_PAGE_ACCESS_TOKEN || '';
              const reply = await deriveReplyForUrl(url, fbToken);
              if (reply) {
                const images = reply.extras && Array.isArray(reply.extras.images) ? reply.extras.images : [];
                if (images.length > 0) {
                  // Step 1: Send the image first
                  await callSendAPI({
                    recipient: { id: senderId },
                    message: {
                      attachment: {
                        type: 'image',
                        payload: { url: images[0], is_reusable: true }
                      }
                    }
                  });
                  // Step 2: OCR text and send after
                  const ocrText = await ocrImageTextViaOpenAI(images[0]);
                  await callSendAPI({
                    recipient: { id: senderId },
                    message: { text: (ocrText && ocrText.trim()) ? ocrText.trim().slice(0, 2000) : 'ไม่พบข้อความในภาพ' }
                  });
                  urlHandled = true;
                } else if (reply.text) {
                  await callSendAPI({
                    recipient: { id: senderId },
                    message: { text: reply.text }
                  });
                  urlHandled = true;
                }
              }
            }
          }

          // Only echo if URL wasn't handled, and the message does NOT contain a URL
          if (!urlHandled && !containsUrl && process.env.ECHO_ENABLED === '1' && senderId && messageText) {
            await callSendAPI({
              recipient: { id: senderId },
              message: { text: `echo: ${messageText}` }
            });
          }

          // Basic postback reply
          if (senderId && event.postback && event.postback.payload) {
            await callSendAPI({
              recipient: { id: senderId },
              message: { text: `postback: ${event.postback.payload}` }
            });
          }
        }
      }
    }
    return res.sendStatus(200);
  } catch (e) {
    console.error('Webhook handler error', e);
    return res.sendStatus(500);
  }
});

// Debug: show config snapshot (secured like other debug endpoints)
app.get('/debug/config', (req, res) => {
  const token = process.env.DEBUG_TOKEN || '';
  const openDebug = process.env.DEBUG_OPEN === '1';
  if (!openDebug && (!token || req.query.token !== token)) {
    return res.sendStatus(403);
  }
  return res.json({
    env: {
      DEBUG_OPEN: process.env.DEBUG_OPEN === '1',
      has_DEBUG_TOKEN: Boolean(process.env.DEBUG_TOKEN),
      has_FB_APP_SECRET: Boolean(process.env.FB_APP_SECRET),
      has_FB_PAGE_ACCESS_TOKEN: Boolean(process.env.FB_PAGE_ACCESS_TOKEN),
      has_FB_USER_ACCESS_TOKEN: Boolean(process.env.FB_USER_ACCESS_TOKEN),
      ECHO_ENABLED: process.env.ECHO_ENABLED === '1',
      SKIP_SIGNATURE: process.env.SKIP_SIGNATURE === '1'
    },
    paths: { logDir, logFile, messagesFile }
  });
});

ensureLogFiles()
  .catch((e) => console.error('ensureLogFiles error', e))
  .finally(() => {
    app.listen(port, () => {
      console.log(`FB webhook listening on http://localhost:${port}`);
    });
  });


