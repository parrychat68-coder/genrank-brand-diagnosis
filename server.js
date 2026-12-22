// 내 브랜드 AI 순위 진단 — GenRank API 프록시 서버 (의존성 없음, Node 18+)
// API 키는 서버 환경변수 GENRANK_API_KEY 에서만 읽습니다. 브라우저에 노출되지 않습니다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const API_BASE = 'https://www.genrank.com/api/v2';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CACHE_TTL_MS = 10 * 60 * 1000; // 10분
const cache = new Map(); // key -> {at, status, body}
const hits = new Map(); // ip -> [timestamps]
const RATE_LIMIT = 60; // 분당 요청 수 (IP 기준)
const RATE_WINDOW_MS = 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > RATE_LIMIT;
}

async function proxyGenRank(res, cacheKey, apiPath) {
  const apiKey = process.env.GENRANK_API_KEY;
  if (!apiKey) {
    return sendJson(res, 503, {
      error: 'api_key_missing',
      message:
        '서버에 GENRANK_API_KEY 환경변수가 설정되지 않았습니다. 배포 환경변수에 GenRank API 키를 등록한 뒤 다시 시도해주세요.',
    });
  }
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    res.writeHead(cached.status, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(cached.body);
  }
  let upstream;
  try {
    upstream = await fetch(API_BASE + apiPath, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'User-Agent': 'genrank-brand-diagnosis/1.0' },
    });
  } catch (e) {
    return sendJson(res, 502, {
      error: 'upstream_unreachable',
      message: 'GenRank API에 연결하지 못했습니다. 잠시 후 다시 시도해주세요.',
    });
  }
  const body = await upstream.text();
  if (upstream.ok) cache.set(cacheKey, { at: Date.now(), status: upstream.status, body });
  res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}


async function fetchGenRank(apiPath) {
  const apiKey = process.env.GENRANK_API_KEY;
  const upstream = await fetch(API_BASE + apiPath, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'User-Agent': 'genrank-brand-diagnosis/1.0' },
  });
  const text = await upstream.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: upstream.status, ok: upstream.ok, text, data };
}

async function handleSearch(res, q) {
  if (!process.env.GENRANK_API_KEY) {
    return sendJson(res, 503, {
      error: 'api_key_missing',
      message: '서버에 GENRANK_API_KEY 환경변수가 설정되지 않았습니다. 배포 환경변수에 GenRank API 키를 등록한 뒤 다시 시도해주세요.',
    });
  }
  const cacheKey = `search:${q.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    res.writeHead(cached.status, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(cached.body);
  }
  let search;
  try {
    search = await fetchGenRank(`/entities/search?q=${encodeURIComponent(q)}&language=ko&limit=20`);
  } catch (e) {
    return sendJson(res, 502, {
      error: 'upstream_unreachable',
      message: 'GenRank API에 연결하지 못했습니다. 잠시 후 다시 시도해주세요.',
    });
  }
  if (!search.ok || !search.data) {
    res.writeHead(search.status, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(search.text);
  }
  const entities = Array.isArray(search.data.entities) ? search.data.entities : [];
  // 검색어와 정확히 같은 slug의 엔티티가 있으면 맨 앞에 합친다 (검색 결과에 없을 수 있음)
  try {
    const slugRes = await fetchGenRank(`/entities/${encodeURIComponent(q)}?language=ko`);
    if (slugRes.ok && slugRes.data) {
      const exact = slugRes.data.entity || (slugRes.data.id ? slugRes.data : null);
      if (exact && exact.id) {
        const rest = entities.filter((e) => e.id !== exact.id);
        search.data.entities = [exact, ...rest];
      }
    }
  } catch {}
  const body = JSON.stringify(search.data);
  cache.set(cacheKey, { at: Date.now(), status: 200, body });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  return res.end(body);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('페이지를 찾을 수 없습니다.');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';

  if (url.pathname.startsWith('/api/')) {
    if (rateLimited(ip)) {
      return sendJson(res, 429, {
        error: 'rate_limited',
        message: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.',
      });
    }
    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, 400, { error: 'missing_q', message: '브랜드명을 입력해주세요.' });
      return handleSearch(res, q);
    }
    if (url.pathname === '/api/overview') {
      const id = (url.searchParams.get('id') || '').trim();
      if (!/^[A-Za-z0-9_-]+$/.test(id)) {
        return sendJson(res, 400, { error: 'missing_id', message: '브랜드를 다시 선택해주세요.' });
      }
      return proxyGenRank(res, `overview:${id}`, `/entities/${encodeURIComponent(id)}/overview?language=ko`);
    }
    return sendJson(res, 404, { error: 'not_found', message: '지원하지 않는 API입니다.' });
  }

  serveStatic(req, res, url.pathname);
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`내 브랜드 AI 순위 진단 서버 실행 중: http://localhost:${PORT}`);
    if (!process.env.GENRANK_API_KEY) {
      console.warn('경고: GENRANK_API_KEY 환경변수가 없어 API 요청은 503을 반환합니다.');
    }
  });
}

module.exports = server;
