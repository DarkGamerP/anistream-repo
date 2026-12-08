import { firefox } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0';
const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'adservice.google', 'acscdn.com',
  'popads.net', 'popcash.net', 'exoclick.com', 'trafficjunky', 'propellerads',
  'monetag', 'propush', 'notix', 'adsterra', 'hilltopads', 'onclicka',
  'galaksion', 'richads', 'evadav', 'tsyndicate', 'realsrv', 'juicyads',
  'mgid', 'revcontent', 'taboola', 'outbrain', 'mc.yandex.ru', 'yandex',
  'in-page-push', 'pushnami', 'izooto', 'onesignal',
  'chankwalliesowenia', 'nappyonsetstiffness', 'vinnyvower', 'unfetedaloofly'
];
const AD_PATH_RE = /\/(popunder|in-page-push|push-worker|sw-check-permissions|ads\/|adserver|vast|vpaid)/i;
const DISPOSABLE_TLD_RE = /\.(cfd|cyou|click|buzz|monster|rest|bar|cam|icu)$/i;
const SAFE_CDN = ['cloudflare', 'jsdelivr', 'unpkg', 'googleapis', 'gstatic', 'jquery', 'jwplayer', 'hls', 'vidsrc', 'megacloud', 'zokoanime', 'strm.cx'];
const ADBLOCK_LIST_URL = 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=plain&showintro=0&mimetype=plaintext';
const ADBLOCK_CACHE_PATH = path.resolve('.adblock-hosts.txt');
const FATAL = ['Target page, context or browser has been closed', 'NS_ERROR_CONNECTION_RESET'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let AD_HOST_SET = new Set();

async function loadAdBlockSet() {
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
  let text = '';
  try {
    const stale = !fs.existsSync(ADBLOCK_CACHE_PATH) || (Date.now() - fs.statSync(ADBLOCK_CACHE_PATH).mtimeMs > maxAgeMs);
    if (stale) {
      const res = await fetch(ADBLOCK_LIST_URL, { signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        text = await res.text();
        fs.writeFileSync(ADBLOCK_CACHE_PATH, text);
      }
    }
    if (!text && fs.existsSync(ADBLOCK_CACHE_PATH)) text = fs.readFileSync(ADBLOCK_CACHE_PATH, 'utf8');
  } catch {
    if (fs.existsSync(ADBLOCK_CACHE_PATH)) text = fs.readFileSync(ADBLOCK_CACHE_PATH, 'utf8');
  }
  const set = new Set();
  for (const line of text.split(/\r?\n/)) {
    const h = line.trim().toLowerCase();
    if (h && !h.startsWith('#')) set.add(h);
  }
  return set;
}

function hostInSet(host) {
  let h = host.toLowerCase();
  while (h) {
    if (AD_HOST_SET.has(h)) return true;
    const dot = h.indexOf('.');
    if (dot < 0) break;
    h = h.slice(dot + 1);
  }
  return false;
}

const isAd = (u, resourceType = '', siteHost = '') => {
  const lower = u.toLowerCase();
  if (AD_HOSTS.some((h) => lower.includes(h)) || AD_PATH_RE.test(lower)) return true;
  let host = '';
  try { host = new URL(u).hostname.toLowerCase(); } catch { return false; }
  if (host && hostInSet(host)) return true;
  if (resourceType === 'script' && host && siteHost && host !== siteHost && !host.endsWith('.' + siteHost)) {
    if (DISPOSABLE_TLD_RE.test(host) && !SAFE_CDN.some((c) => host.includes(c))) return true;
  }
  return false;
};
const writeJson = (p, d) => fs.writeFileSync(p, JSON.stringify(d, null, 2));

const targets = JSON.parse(fs.readFileSync('targets.json', 'utf8'));
const args = process.argv.slice(2);
let siteId;
let interactive = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--interactive') interactive = true;
  else if (args[i] === '--site' && !siteId && args[i + 1] && !args[i + 1].startsWith('--')) siteId = args[++i];
  else {
    console.error('Usage: node extract-sites.mjs [--site <id>] [--interactive]');
    process.exit(1);
  }
}
const selectedTargets = siteId ? targets.filter((site) => site.id === siteId) : targets;
if (siteId && !selectedTargets.length) {
  console.error(`Unknown site: ${siteId}. Available sites: ${targets.map((site) => site.id).join(', ')}`);
  process.exit(1);
}
const repoPath = path.resolve('repo.json');
const repo = fs.existsSync(repoPath)
  ? JSON.parse(fs.readFileSync(repoPath, 'utf8'))
  : { repoId: 'anistream-personal-repo', name: 'AniStream Personal Sites', author: 'your-github-username', version: 1, updatedAt: '', sites: [] };

async function newContext(browser, siteHost = '') {
  const context = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, permissions: [] });
  await context.addInitScript(() => {
    window.open = () => null;
    if (window.Notification) {
      Object.defineProperty(Notification, 'permission', { get: () => 'denied' });
      Notification.requestPermission = () => Promise.resolve('denied');
    }
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = () => Promise.reject(new Error('Blocked by adshield'));
    }
  });
  await context.route('**/*', (route) => {
    const req = route.request();
    if (isAd(req.url(), req.resourceType(), siteHost)) return route.abort().catch(() => {});
    return route.continue().catch(() => {});
  });
  return context;
}

async function navigate(page, url, checkStatic = false) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  if (response && response.status() >= 400) throw new Error(`HTTP ${response.status()}`);
  if (!checkStatic || !response) return false;
  const html = await response.text();
  return page.evaluate(checkInitialStaticSpa, html);
}

async function openWithMirrorFallback(browser, site, onPage) {
  const bases = [site.baseUrl, ...(site.mirrors || [])];
  let unknownHostFailures = 0;
  for (const base of bases) {
    const clean = base.replace(/\/$/, '');
    const url = clean + (interactive ? '' : site.searchPath || '');
    let siteHost = '';
    try { siteHost = new URL(clean).hostname.toLowerCase(); } catch { /* ignore */ }
    let context;
    try {
      context = await newContext(browser, siteHost);
      const page = await context.newPage();
      page.on('popup', (popup) => popup.close().catch(() => {}));
      const capture = await onPage(page);
      const requiresJsRender = await navigate(page, url, true);
      if (!interactive) await waitForCatalog(page);
      console.log(`  OK ${url}`);
      return { context, page, baseUrl: clean, requiresJsRender, capture };
    } catch (e) {
      const msg = String(e.message || e).split('\n')[0];
      if (msg.includes('NS_ERROR_UNKNOWN_HOST')) unknownHostFailures++;
      console.log(`  FAIL ${url} (${FATAL.some((f) => msg.includes(f)) ? 'crash/reset' : 'error'}: ${msg}) -> next mirror`);
      if (context) await context.close().catch(() => {});
    }
  }
  const err = new Error('all mirrors failed');
  err.allUnknownHost = bases.length > 0 && unknownHostFailures === bases.length;
  throw err;
}

async function waitForCatalog(page) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await page.waitForSelector('mat-card, img[src*="http"]', { state: 'attached', timeout: 5000 }).catch(() => {});
}

function checkInitialStaticSpa(source) {
  const staticDoc = new DOMParser().parseFromString(source, 'text/html');
  const html = staticDoc.body.innerHTML;
  const hasAppShell = /<app-root\b[^>]*>\s*<\/app-root>/i.test(html) ||
    !!staticDoc.getElementById('__NEXT_DATA__') ||
    /<div\b[^>]*id=["']?(app|__nuxt|root)["'][^>]*>\s*<\/div>/i.test(html);
  const inChrome = (el) => !!el.closest('header, nav, footer, aside, [role="navigation"], [role="banner"]');
  const BAD_LINK = /\/(sign[-_]?in|create[-_]?account|login|register|signup|w\.?2\.?g|watch2gether|random|news|community|trending|home|search|browse|categories|tags|images|apps|livetv|live[-_]?tv|sports|discord|mal|anilist)(\/|$|\?)/i;
  const mediaLinks = new Set([...staticDoc.querySelectorAll('a[href]')].flatMap((a) => {
    if (inChrome(a)) return [];
    try {
      const url = new URL(a.getAttribute('href'), location.href);
      const hasPoster = a.querySelector('img, picture, [style*="background-image"]') ||
        a.closest('mat-card, [class*="drama-item"], [class*="movie-item"]');
      const route = url.hash.startsWith('#/') ? url.hash.slice(1) : url.pathname;
      const mediaPath = /\/(watch|anime|movie|tv|series|drama|video|episode|play)s?\//i.test(route);
      if (url.origin === location.origin && route !== '/' && !BAD_LINK.test(route) &&
          (hasPoster || mediaPath)) return [route + url.search];
    } catch { /* ignore invalid URLs */ }
    return [];
  }));
  return hasAppShell || mediaLinks.size < 4;
}

async function clearAdOverlays(page) {
  await page.evaluate(() => {
    const vw = window.innerWidth || 1366;
    const vh = window.innerHeight || 900;
    const BAD_TXT = /("Allow"\s+in\s+order\s+to\s+continue|click\s+allow|disable\s+adblock|download\s+apk)/i;
    for (const el of [...document.body.querySelectorAll('*')]) {
      if (!el.isConnected || el === document.body) continue;
      const txt = (el.textContent || '').trim();
      if (txt.length < 300 && BAD_TXT.test(txt) && !el.querySelector('video, iframe')) {
        const st = getComputedStyle(el);
        if (st.position === 'fixed' || st.position === 'absolute') { el.remove(); continue; }
      }
      const st = getComputedStyle(el);
      if (st.position !== 'fixed' && st.position !== 'absolute') continue;
      const z = parseInt(st.zIndex, 10) || 0;
      if (z < 50 && st.opacity !== '0') continue;
      const r = el.getBoundingClientRect();
      if (r.width >= vw * 0.75 && r.height >= vh * 0.75 && !el.querySelector('video, iframe, input, a[href]')) {
        el.remove();
      }
    }
    document.body.style.overflow = 'auto';
    document.documentElement.style.overflow = 'auto';
  }).catch(() => {});
}

async function lazyScroll(page) {
  await page.waitForSelector('img', { timeout: 8000 }).catch(() => {});
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.scrollBy(0, 1500)).catch(() => {});
    await sleep(600);
  }
  await sleep(3500);
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await clearAdOverlays(page);
}

// ---------- in-page analyzers ----------
function discoverCatalogLinks() {
  const BAD = /\/(w2g|watch2gether|random|news|community|discord|contact|login|register|signup|dmca|terms|privacy|donate|android-app|ios-app|faq|about)(\/|$|\?)/i;
  const rules = [
    [/\/filter(\/|\?|$)/i, 10], [/\/browse(\/|\?|$)/i, 9], [/\/explore(\/|\?|$)/i, 8],
    [/\/catalog(\/|\?|$)/i, 7], [/\/list(\/|\?|$)/i, 7],
    [/\/drama(\/|\?|$)/i, 6], [/\/series(\/|\?|$)/i, 6], [/\/shows?(\/|\?|$)/i, 6],
    [/\/movies?(\/|\?|$)/i, 5], [/\/anime(\/|\?|$)/i, 5], [/\/tv(\/|\?|$)/i, 5],
    [/\/search(\/|\?|$)/i, 3], [/\/az-list(\/|\?|$)/i, 2]
  ];
  const best = new Map();
  document.querySelectorAll('a[href]').forEach((a) => {
    let u;
    try { u = new URL(a.getAttribute('href'), location.href); } catch { return; }
    if (u.origin !== location.origin || BAD.test(u.pathname)) return;
    let score = 0;
    for (const [re, s] of rules) if (re.test(u.pathname + u.search)) { score = Math.max(score, s); }
    if (!score) return;
    const depth = u.pathname.split('/').filter(Boolean).length;
    if (depth > 2) score -= 3;
    if (depth === 2 && !/filter|browse|catalog|az-list|explore|drama|series|movies|shows/.test(u.pathname)) score -= 2;
    if (!best.has(u.href) || best.get(u.href) < score) best.set(u.href, score);
  });
  return [...best.entries()].map(([href, score]) => ({ href, score })).sort((a, b) => b.score - a.score).slice(0, 8);
}

function detectLazyImgAttr() {
  const imgs = [...document.querySelectorAll('img')].filter((i) => !i.closest('header, nav, footer'));
  const n = (a) => imgs.filter((i) => i.hasAttribute(a)).length;
  if (n('data-src') >= 3) return 'data-src';
  if (n('data-lazy-src') >= 3) return 'data-lazy-src';
  return 'src';
}

function analyzeGrid(lazyAttr, clicked = null) {
  const BAD_PATH = /\/(sign[-_]?in|create[-_]?account|login|register|signup|w\.?2\.?g|watch2gether|random|news|community|trending|popular|home|search|browse|categories|tags|genres|images|gallery|apps|download[-_]?apk|premium|membership|live[-_]?tv|sports|tv[-_]?channels|discord|contact|dmca|terms|privacy|faq|about)(\/|$|\?)/i;
  const BAD_HOST = /(discord\.|myanimelist\.|anilist\.co|(^|\.)mal\.)/i;
  const BAD_TEXT = /^(sign in|create account|login|register|signup|w\.?2\.?g|watch2gether|random|news|community|trending|popular|home|search|browse|categories|tags|genres|images|gallery|apps|download apk|premium|membership|livetv|live tv|sports|tv channels|discord|mal|anilist|contact|dmca|terms|privacy|faq|about)$/i;
  const BAD_IMG = /(\/favicon|\/logo|\/icon|\/avatar)/i;
  const inChrome = (el) => !!el.closest('header, nav, footer, aside, [role="navigation"], [role="banner"]');
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const goodLink = (a) => {
    if (!a || inChrome(a)) return false;
    const h = a.getAttribute('href') || '';
    if (!h || /^(#(?!\/)|javascript:|mailto:)/i.test(h)) return false;
    let u; try { u = new URL(h, location.href); } catch { return false; }
    const route = u.hash.startsWith('#/') ? u.hash.slice(1) : u.pathname;
    if (u.origin !== location.origin || u.href === location.href || route === '/' ||
        BAD_PATH.test(route + u.search) || BAD_HOST.test(u.host)) return false;
    return ![a.textContent, a.title, a.getAttribute('aria-label')].some((value) =>
      BAD_TEXT.test((value || '').trim().replace(/\s+/g, ' ')));
  };
  const TW_UTIL = /^(flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|group|peer|rounded|overflow|cursor|transition|duration|ease|shadow|border|bg|text|font|leading|tracking|space|gap|col|row|items|justify|self|place|z|opacity|scale|hover|focus|w|h|min|max|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr)(-.*)?$/;
  const okClass = (c) => /^[a-zA-Z][\w-]*$/.test(c) && !/[:\[\]\/]/.test(c) && c.length <= 28 && !/\d{3,}/.test(c) && !TW_UTIL.test(c) && !/^(active|show|hide|lazyload|lazyloaded|loaded|swiper-slide.*)$/.test(c);
  const sel = (el) => {
    const c = [...el.classList].find(okClass);
    return el.tagName.toLowerCase() + (c ? '.' + c : '');
  };
  const bgOf = (el) => {
    const s = el.getAttribute('style') || '';
    const m = /background-image:\s*url\((['"]?)(.*?)\1\)/i.exec(s);
    return m ? m[2] : '';
  };
  const hasS1 = (el) => el.tagName === 'A' && !!el.querySelector('img');
  const hasS2img = (el) => !!el.querySelector('img');
  const hasS3 = (el) => !!bgOf(el) || !!el.querySelector('[style*="background-image"]');
  const hasS4 = (el) => !!el.querySelector('picture source[srcset], picture source[data-srcset]');
  const explicitCards = 'mat-card, [class*="drama-item"], [class*="movie-item"]';
  const mediaLinks = 'a[href*="/Drama/" i], a[href*="/Movie/" i], a[href*="/TV/" i], a[href*="/Series/" i]';
  const isCardTag = (el) => el.matches(`${explicitCards}, div.flw-item, article, li, figure, mat-grid-tile, div[class*="item"], div[class*="card"], div[class*="poster"], div[class*="movie"], div[class*="drama"], div[class*="show"], div[class*="video"], div[class*="tile"]`);
  const linkOf = (el) => el.tagName === 'A' ? el :
    [...el.querySelectorAll(mediaLinks)].find(goodLink) || [...el.querySelectorAll('a[href]')].find(goodLink);
  const hasMediaSlug = (a) => {
    try {
      const p = new URL(a.getAttribute('href'), location.href).pathname.replace(/\/+$/, '');
      return p.length > 1 && !BAD_PATH.test(p) && /[a-z0-9]{2,}/i.test(p.split('/').pop() || '');
    } catch { return false; }
  };
  const isPlainSib = (el) => el.matches('div, a, article, li, figure');
  const strategies = [
    { id: 1, ok: (el) => (hasS1(el) || el.matches(mediaLinks)) && goodLink(el) },
    { id: 2, ok: (el) => isCardTag(el) && (el.matches(explicitCards) || hasS2img(el)) && goodLink(linkOf(el)) },
    { id: 3, ok: (el) => hasS3(el) && !!linkOf(el) && goodLink(linkOf(el)) },
    { id: 4, ok: (el) => hasS4(el) && !!linkOf(el) && goodLink(linkOf(el)) },
    { id: 5, ok: (el) => isPlainSib(el) && (hasS2img(el) || hasS3(el)) && !!linkOf(el) && goodLink(linkOf(el)) && hasMediaSlug(linkOf(el)) }
  ];
  const seeds = [...document.querySelectorAll(`img, [style*="background-image"], picture, ${explicitCards}, ${mediaLinks}`)].filter((e) => !inChrome(e));
  let best = null;
  const clickedCard = clicked?.closest(explicitCards);
  const scoreGroup = (items, score) => {
    if (clickedCard && items.includes(clickedCard)) return score + 2e6;
    if (clicked && items.some((item) => item.contains(clicked))) return score + 1e6;
    return score;
  };
  for (const st of strategies) {
    const groups = new Map();
    for (const seed of seeds) {
      let el = seed;
      for (let d = 0; d < 6 && el; d++, el = el.parentElement) {
        if (!el.parentElement || inChrome(el) || el === document.body) break;
        if (!st.ok(el)) continue;
        const key = st.id === 5 ? el.tagName.toLowerCase() : sel(el);
        const pm = groups.get(el.parentElement) || new Map();
        const set = pm.get(key) || new Set();
        set.add(el); pm.set(key, set); groups.set(el.parentElement, pm);
      }
    }
    for (const [parent, pm] of groups) {
      for (const [key, set] of pm) {
        const items = [...set].filter((e) => (st.id === 5 ? e.tagName.toLowerCase() : sel(e)) === key);
        const score = scoreGroup(items, items.length + (st.id === 2 ? 0.5 : 0) + (st.id === 5 ? -0.2 : 0) + (key.includes('flw-item') ? 1 : 0));
        if (items.length < 4 && score < 1e6) continue;
        if (!best || score > best.score) best = { score, items, key, parent, strat: st.id };
      }
    }
  }
  // Strategy 6: Visual Poster Bounding-Box Collector
  const s6Groups = new Map();
  for (const seed of seeds) {
    const rect = seed.getBoundingClientRect();
    if (rect.width < 90 || rect.height < 110 || rect.width >= rect.height ||
        getComputedStyle(seed).visibility !== 'visible') continue;
    const ancestor = seed.closest('a[href]');
    let card = goodLink(ancestor) ? ancestor : seed;
    // Consider the poster link and its wrappers so sibling titles and badges survive.
    for (let depth = 0; depth <= 2 && card?.parentElement && card !== document.body;
      depth++, card = card.parentElement) {
      if (inChrome(card) || !goodLink(linkOf(card))) continue;
      const key = sel(card);
      const groups = s6Groups.get(card.parentElement) || new Map();
      const items = groups.get(key) || new Set();
      items.add(card);
      groups.set(key, items);
      s6Groups.set(card.parentElement, groups);
    }
  }
  for (const [parent, pm] of s6Groups) {
    for (const [key, set] of pm) {
      const items = [...set].filter((e) => sel(e) === key);
      const score = scoreGroup(items, items.length + 0.6 + (items.some((item) => item.querySelector('h2, h3, h4, [class*="title"]')) ? 0.5 : 0));
      if (items.length < 4 && score < 1e6) continue;
      if (!best || score > best.score) best = { score, items, key, parent, strat: 6 };
    }
  }
  if (!best || (clicked && best.score < 1e6)) return { detectedGrids: [], pagination: null };
  const { items, key, parent, strat } = best;
  if (clicked) {
    const index = items.findIndex((item) => item.contains(clicked));
    if (index > 0) items.unshift(...items.splice(index, 1));
  }
  const probe = items.slice(0, 5);
  const find = (it, selector) => it.matches(selector) ? it : it.querySelector(selector);
  const present = (cands) => cands.filter((c) => probe.some((it) => find(it, c)));
  let linkC = present(['h3.film-name a', '.film-name a', 'a.film-poster-ahref', 'h2 a', 'h3 a', 'h4 a', 'a.name', 'a[class*="title"]', 'a[class*="poster"]', 'a[class*="link"]'])
    .filter((c) => probe.every((it) => !find(it, c) || goodLink(find(it, c))));
  if (!linkC.length) {
    const links = probe.map(linkOf).filter(Boolean);
    const key = links[0] && sel(links[0]);
    linkC = [key && links.every((a) => a.matches(key)) ? key + '[href]' : 'a[href]'];
  }
  let titleC = present(['h3.film-name a', '.film-name a', '.dynamic-name', '.film-name', 'h3 a', 'h2 a', 'h4 a', 'h3', 'h2', 'h4', "[class*='title']", "[class*='name']"]);
  if (!titleC.length) titleC = present(['a[title]', 'img[alt]']);
  if (!titleC.length) titleC = linkC;
  const tagC = present(['.tick-sub', '.tick-dub', '.tick-eps', '.tick-item', '.fdi-item', "[class*='badge']", "[class*='quality']", '[class*="genre"] a', 'a[href*="/tag/"]']);
  const firstImg = probe.map((p) => find(p, 'img')).find(Boolean);
  let imageSel; let attribute;
  if (!firstImg && present(['[style*="background-image"]']).length) { imageSel = '[style*="background-image"]'; attribute = 'style'; }
  else if (!firstImg) { imageSel = 'picture source'; attribute = present(['picture source[data-srcset]']).length ? 'data-srcset' : 'srcset'; }
  else {
    const ic = firstImg ? [...firstImg.classList].find(okClass) : null;
    imageSel = ic ? `img.${ic}, img` : 'img';
    attribute = ['data-src', 'data-lazy-src', lazyAttr, 'src'].find((attr) => attr && firstImg.hasAttribute(attr)) || 'src';
  }
  const imgUrl = (it) => {
    const im = find(it, 'img');
    let u = im?.getAttribute('data-src') || im?.getAttribute('data-lazy-src') || im?.currentSrc || im?.getAttribute('src') || '';
    if (!u || u.startsWith('data:')) {
      const so = it.querySelector('picture source');
      u = (so?.getAttribute('srcset') || so?.getAttribute('data-srcset') || '').split(',')[0].trim().split(' ')[0] || u;
    }
    if (!u || u.startsWith('data:')) u = bgOf(it) || bgOf(it.querySelector('[style*="background-image"]') || it) || '';
    if (!u || u.startsWith('data:') || BAD_IMG.test(u)) return '';
    return abs(u);
  };
  const seen = new Set(); const samples = []; const cardTags = new Set();
  for (const it of items) {
    let a = null;
    for (const c of linkC) { a = find(it, c); if (goodLink(a)) break; a = null; }
    a = a || linkOf(it);
    if (!goodLink(a)) continue;
    const title = [...titleC.map((c) => find(it, c)), a, find(it, 'img')]
      .flatMap((e) => [e?.getAttribute('title'), e?.getAttribute('data-jname'), e?.getAttribute('alt'), e?.textContent])
      .map((value) => value?.trim().replace(/\s+/g, ' ')).find(Boolean) || '';
    const href = abs(a.getAttribute('href'));
    const thumbnail = imgUrl(it);
    const visibleTags = tagC.length ? [...it.querySelectorAll(tagC.join(', '))].map((n) => n.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean) : [];
    const isChromeTitle = BAD_TEXT.test(title) || (title === title.toUpperCase() && /^(SIGN|LOG|JOIN|CREATE|VIEW|MORE|ALL|NEXT|PREV|MENU|HOME|NEWS|LIVE|APPS|TAGS)\b/.test(title));
    if (!title || title.length < 2 || isChromeTitle || !href || !thumbnail || seen.has(href)) continue;
    seen.add(href);
    visibleTags.forEach((tag) => cardTags.add(tag));
    if (samples.length < 15) samples.push({ title, href, thumbnail, visibleTags });
  }
  const containerSelector = `${sel(parent)} > ${key}`;
  const nx = document.querySelector('a[rel="next"], .page-item.active + .page-item a, a.page-link[title="Next"], a[title="Next"]');
  return {
    detectedGrids: [{
      containerSelector, itemCount: items.length, strategy: strat,
      jsoupSelectors: {
        linkSelector: linkC.join(', '),
        titleSelector: titleC.join(', '),
        image: { selector: imageSel, attribute, sampleUrl: samples[0]?.thumbnail || '' },
        visibleTagsSelector: tagC.length ? tagC.join(', ') : null
      },
      samples
    }],
    pagination: nx ? abs(nx.getAttribute('href')) : null,
    cardTags: [...cardTags]
  };
}

function analyzeFilters() {
  const SKIP = new Set(['sm', 'sd', 'em', 'ed']);
  const PLACE = new Set(['year', 'month', 'day', 'default', 'all', 'any']);
  const keyMap = [[/genre/i, 'Genres'], [/countr/i, 'Country'], [/categor/i, 'Categories'], [/^tags?(?:\[\])?$/i, 'Tags'], [/^type$/i, 'Type'], [/status/i, 'Status'], [/rat/i, 'Rating'], [/score/i, 'Score'], [/season/i, 'Season'], [/lang/i, 'Language'], [/sort/i, 'Sort']];
  const label2key = (n) => { for (const [re, k] of keyMap) if (re.test(n)) return k; return n; };
  const clean = (arr) => arr.filter((o) => o.label && o.value !== '' && o.value != null && !PLACE.has(o.label.trim().toLowerCase()) && !/^(all|any)\b/i.test(o.label.trim()));
  const txt = (e) => e.textContent.trim().replace(/\s+/g, ' ');
  const groups = {}; const paramNames = {};
  const put = (name, opts, param) => {
    const k = label2key(name);
    if (SKIP.has(k) || !opts.length) return;
    const cur = groups[k] || (groups[k] = []);
    for (const o of opts) if (!cur.some((x) => x.label === o.label && x.value === o.value)) cur.push(o);
    paramNames[k.toLowerCase()] = paramNames[k.toLowerCase()] || param || k.toLowerCase();
  };
  // A: selects
  const dropdowns = [];
  document.querySelectorAll('select').forEach((s, i) => {
    const name = s.name || s.id || `select_${i}`;
    if (SKIP.has(name)) return;
    const options = clean([...s.options].map((o) => ({ label: txt(o), value: o.value })));
    if (!options.length) return;
    dropdowns.push({ name, id: s.id || '', options });
    put(name, options, name);
  });
  // B: checkbox / radio
  const im = {};
  document.querySelectorAll('input[type=checkbox], input[type=radio]').forEach((inp, i) => {
    const name = inp.name || `input_${i}`;
    if (SKIP.has(name)) return;
    const lbl = (inp.id && document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)) || inp.closest('label') || inp.parentElement;
    (im[name] ||= { name, type: inp.type, options: [] }).options.push({ label: txt(lbl || inp), value: inp.value });
  });
  const inputGroups = Object.values(im).map((g) => ({ ...g, options: clean(g.options) })).filter((g) => g.options.length);
  inputGroups.forEach((g) => put(g.name, g.options, g.name.replace(/\[\]$/, '')));
  // C: on-page chips
  const cm = {};
  document.querySelectorAll('[data-genre], [data-tag], [data-id], [data-value], .f-genre-item, .genre-list a, .filter-item, [role="option"]').forEach((el) => {
    if (el.closest('header, nav, footer, select') || el.tagName === 'OPTION') return;
    if (el.matches('[data-id], [data-value]') &&
        !el.closest('[class*="filter"], [class*="genre"], [role="listbox"], [class*="chip"]')) return;
    const label = txt(el);
    if (!label || label.length > 40) return;
    const attr = ['data-value', 'data-genre', 'data-tag', 'data-id'].find((a) => el.hasAttribute(a));
    const href = el.getAttribute('href') || '';
    const value = (attr && el.getAttribute(attr)) || (href ? href.split('?')[0].split('/').filter(Boolean).pop() : '') || label;
    const grp = el.closest('[class*="genre"], [class*="filter"], [role="listbox"], ul');
    const isGenre = el.matches('.f-genre-item, [data-genre], .genre-list a') || /genre/i.test(grp?.className || '') || /genre/i.test(grp?.id || '');
    const name = isGenre ? 'Genres' : (attr === 'data-tag' ? 'Tags' : (grp?.id || [...(grp?.classList || [])][0] || 'Tags'));
    (cm[name] ||= []).push({ label, value });
  });
  const customDataFilters = Object.entries(cm).map(([name, options]) => ({ name, options: clean(options) })).filter((g) => g.options.length);
  customDataFilters.forEach((g) => put(g.name, g.options, g.name === 'Genres' ? 'genres' : g.name));
  const forms = [...document.querySelectorAll('form')].map((f) => ({
    action: new URL(f.getAttribute('action') || '', location.href).href,
    method: (f.method || 'get').toLowerCase(),
    inputs: [...f.querySelectorAll('input[name], select[name]')].map((i) => ({ name: i.name, type: i.type || i.tagName.toLowerCase() }))
  }));
  const isSearch = (i) => i.type === 'search' || /^(keyword|q|query|s|search)$/i.test(i.name);
  const sf = forms.find((f) => f.method === 'get' && f.inputs.some(isSearch));
  const qp = sf?.inputs.find(isSearch)?.name;
  const tags = [...new Set(Object.values(groups).flat().map((o) => o.label))];
  return {
    forms, dropdowns, inputGroups, customDataFilters, filterGroups: groups, filterParamKeys: [...new Set(Object.values(paramNames))],
    tagsAndCategories: tags, totalTagsFound: tags.length,
    searchAction: sf?.action || null, queryParam: qp || null
  };
}

function discoverTaxonomyLinks() {
  const rules = [
    [/\/browse(\/|\?|$)/i, 10], [/\/categories(\/|\?|$)/i, 9], [/\/tags(\/|\?|$)/i, 9],
    [/\/genres(\/|\?|$)/i, 8], [/\/drama-list(\/|\?|$)/i, 8], [/\/filter(\/|\?|$)/i, 6]
  ];
  const out = new Map();
  document.querySelectorAll('a[href]').forEach((a) => {
    let u; try { u = new URL(a.getAttribute('href'), location.href); } catch { return; }
    if (u.origin !== location.origin || u.href === location.href) return;
    let s = 0;
    for (const [re, sc] of rules) if (re.test(u.pathname)) s = Math.max(s, sc);
    if (s && (!out.has(u.href) || out.get(u.href) < s)) out.set(u.href, s);
  });
  return [...out.entries()].sort((a, b) => b[1] - a[1]).map(([href]) => href);
}

function extractTaxonomyFromPage() {
  const txt = (e) => e.textContent.trim().replace(/\s+/g, ' ');
  const COUNTRY_RE = /^(south korea|korea|china|japan|thailand|taiwan|hong kong|philippines|india|vietnam|indonesia|usa|uk|other asia)$/i;
  const CAT_RE = /^(anime|movies?|series|ova|3d|drama|tv|shows?|hentai|uncensored|censored)$/i;
  const groups = { Country: [], Categories: [], Genres: [], Tags: [] };
  const selectors = 'a[href*="/tag"], a[href*="/genre"], a[href*="/categor"], a[href*="/country"], a[href*="/drama-list"], [class*="tag"] a, [class*="genre"] a, [class*="categor"] a, [class*="country"] a, [class*="chip"], [role="tab"], [role="option"]';
  document.querySelectorAll(selectors + ', nav a[href]').forEach((el) => {
    if (el.closest('footer, aside')) return;
    let label = txt(el).replace(/\s*\(\d+\)\s*$/, '').replace(/\s+\d+$/, '').trim();
    if (!label || label.length > 35 || /^(all|any|more|view all|browse|drama list|categories|genres|tags|countries)$/i.test(label)) return;
    if (!el.matches(selectors) && !COUNTRY_RE.test(label) && !CAT_RE.test(label)) return;
    const href = el.getAttribute('href') || '';
    const hint = href + ' ' + (el.closest('[class*="tag"], [class*="genre"], [class*="categor"], [class*="country"]')?.className || '');
    const group = COUNTRY_RE.test(label) || /countr/i.test(hint) ? 'Country' :
      CAT_RE.test(label) || /categor/i.test(hint) ? 'Categories' : /genre/i.test(hint) ? 'Genres' : 'Tags';
    let url;
    try { if (href) url = new URL(href, location.href); } catch { return; }
    const value = el.getAttribute('data-value') || url?.searchParams.get(group.toLowerCase()) ||
      url?.searchParams.values().next().value || url?.pathname.split('/').filter(Boolean).pop() ||
      label.toLowerCase().replace(/\s+/g, '-');
    if (!groups[group].some((item) => item.label.toLowerCase() === label.toLowerCase())) groups[group].push({ label, value });
  });
  return groups;
}

function extractVideoTags() {
  const out = []; const seen = new Set();
  document.querySelectorAll('a[href*="/genre/"], a[href*="/tag/"], a[href*="/category/"], [class*="genre"] a, [class*="tag"] a').forEach((a) => {
    if (a.closest('header, nav, footer')) return;
    const label = a.textContent.trim().replace(/\s+/g, ' ');
    const value = (a.getAttribute('href') || '').split('?')[0].split('/').filter(Boolean).pop() || label;
    if (label && label.length <= 35 && !seen.has(label.toLowerCase())) { seen.add(label.toLowerCase()); out.push({ label, value }); }
  });
  return out;
}

function pageState(episodeSelectors) {
  const hasEps = episodeSelectors.some((selector) => [...document.querySelectorAll(selector)]
    .some((item) => !item.closest('header, nav, footer, aside')));
  const hasPlayer = !!document.querySelector('video, iframe#iframe-embed, #player iframe, [class*="player"] iframe, iframe[allowfullscreen]');
  const links = [...document.querySelectorAll('a[href]')].filter((a) =>
    !a.closest('header, nav, footer, aside') && a.origin === location.origin && a.href !== location.href);
  const cta = links.find((a) => /^\s*watch( now)?\s*$/i.test(a.textContent) || a.matches('.btn-play')) ||
    links.find((a) => a.matches('a[href*="/watch/"], a[href*="/videos/"], a[href*="/episode"], a[href*="/play/"], a[href*="?ep="]'));
  return { hasEps, hasPlayer, cta: cta?.href || null };
}

const episodeSelectors = [
  'div.ss-list > a.ssl-item', '.ss-list a.ep-item', 'a[data-number]', 'button[data-ep]',
  '[class*="episode"] a[href*="?ep="]', '[class*="episode"] a[href*="/episode"]',
  '[class*="episode-list"] a[href]', '[class*="episode-list"] button', '[class*="episodes"] a[href]',
  '[class*="episodes"] button'
];

function analyzeWatch(cands) {
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const okClass = (c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28 && !/\d{3,}/.test(c);
  const sel = (el) => el.tagName.toLowerCase() + (([...el.classList].find(okClass)) ? '.' + [...el.classList].find(okClass) : '');
  let epSel = null; let els = [];
  for (const c of cands) { els = [...document.querySelectorAll(c)].filter((e) => !e.closest('header, nav, footer, aside')); if (els.length) { epSel = c; break; } }
  const grids = [];
  if (epSel) {
    const first = els[0];
    const own = sel(first);
    const seen = new Set(); const samples = [];
    for (const e of els) {
      const href = abs(e.getAttribute('href'));
      const title = (e.getAttribute('title') || e.querySelector('.ep-name, .e-dynamic-name')?.textContent || e.textContent).trim().replace(/\s+/g, ' ');
      const key = href || title;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      samples.push({ title, href, thumbnail: null, visibleTags: [] });
      if (samples.length >= 15) break;
    }
    grids.push({
      containerSelector: epSel, itemCount: els.length,
      jsoupSelectors: {
        linkSelector: `${own}, a[href*='?ep=']`,
        titleSelector: '.ep-name, .e-dynamic-name, [title]',
        image: { selector: null, attribute: null, sampleUrl: null },
        visibleTagsSelector: null
      },
      samples
    });
  }
  const BADF = /nappyonsetstiffness|doubleclick|googlesyndication|acscdn|popads/i;
  const iframes = [...document.querySelectorAll('iframe')]
    .map((f) => ({ id: f.id || '', src: abs(f.getAttribute('src') || f.getAttribute('data-src')) }))
    .filter((f) => /^https?:\/\//i.test(f.src) && !BADF.test(f.src));
  return { iframes, detectedGrids: grids };
}

function analyzeControls() {
  const txt = (e) => e.textContent.trim().replace(/\s+/g, ' ');
  const audio = [];
  const addAudio = (n) => { if (!audio.some((a) => a.label.toLowerCase() === n.toLowerCase())) audio.push({ label: n, active: false }); };
  if (document.querySelector('.servers-sub')) addAudio('Sub');
  if (document.querySelector('.servers-dub')) addAudio('Dub');
  if (document.querySelector('.servers-raw')) addAudio('Raw');
  document.querySelectorAll('button, a, [role="tab"]').forEach((e) => {
    const t = txt(e);
    if (/^(sub|dub|raw)$/i.test(t)) addAudio(t[0].toUpperCase() + t.slice(1).toLowerCase());
  });
  const active = [...document.querySelectorAll('.servers-sub, .servers-dub')].find((e) => e.offsetParent !== null);
  audio.forEach((a, i) => { a.active = active ? active.className.includes(a.label.toLowerCase()) : i === 0; });
  if (audio.length && !audio.some((a) => a.active)) audio[0].active = true;
  const servers = [];
  document.querySelectorAll('.server-item, [data-server-id]').forEach((e) => {
    const label = txt(e).slice(0, 40);
    if (!label) return;
    const a = e.closest('.servers-sub') ? 'Sub' : e.closest('.servers-dub') ? 'Dub' : '';
    const id = (e.getAttribute('data-server-id') || label).toLowerCase().replace(/\s+/g, '');
    if (!servers.some((s) => s.label === label && s.audio === a)) servers.push({ id, label, audio: a });
  });
  const q = [];
  document.querySelectorAll('button, a, li').forEach((e) => {
    const t = txt(e);
    if (/^(360|480|720|1080|2160)p$/i.test(t) && !q.includes(t)) q.push(t);
  });
  return { audioOptions: audio, servers, qualities: q.map((label) => ({ label })) };
}

async function fetchVariants(context, url, h) {
  let res;
  try {
    res = await context.request.get(url, { headers: h, timeout: 6000 });
    if (!res.ok()) return null;
    const lines = (await res.text()).split(/\r?\n/);
    if (!lines[0]?.trim().startsWith('#EXTM3U')) {
      return lines.join('\n').slice(0, 1000).match(/<MPD[\s>]/i) ? { deliveryType: 'DASH', variants: [] } : null;
    }
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const bw = /BANDWIDTH=(\d+)/.exec(lines[i]);
      const rs = /RESOLUTION=(\d+x\d+)/.exec(lines[i]);
      const next = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
      variants.push({ resolution: rs?.[1] || '', bandwidth: bw ? Number(bw[1]) : 0, url: next ? new URL(next, url).href : '' });
    }
    return { deliveryType: variants.length ? 'HLS_MASTER' : 'HLS_SINGLE', variants };
  } catch {
    return null;
  } finally {
    await res?.dispose().catch(() => {});
  }
}

async function discoverCatalogUrl(page, baseUrl) {
  const links = await page.evaluate(discoverCatalogLinks).catch(() => []);
  if (!links.length) return baseUrl;
  console.log(`  catalog candidates: ${links.slice(0, 3).map((l) => `${l.href} (${l.score})`).join(', ')}`);
  return links[0].href;
}

async function probeLiveSearch(context, pageUrl) {
  let tab;
  try {
    tab = await context.newPage();
    tab.on('popup', (pop) => pop.close().catch(() => {}));
    await tab.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await tab.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await clearAdOverlays(tab);
    const inputSel = await tab.evaluate(() => {
      const candidates = ['input[type="search"], input[placeholder*="search" i], input[name*="search" i], input[aria-label*="search" i]', 'header input[type="text"], nav input[type="text"], input[role="searchbox"]'];
      const vis = candidates.flatMap((selector) => [...document.querySelectorAll(selector)])
        .find((i) => !i.disabled && !i.readOnly && i.offsetWidth > 0 && i.offsetHeight > 0 &&
          getComputedStyle(i).visibility === 'visible' && !/email|password|user/i.test(i.name + i.type + i.placeholder));
      if (!vis) return null;
      vis.setAttribute('data-ani-search-probe', '1');
      return 'input[data-ani-search-probe="1"]';
    }).catch(() => null);
    if (!inputSel) return null;
    const before = tab.url();
    const loc = tab.locator(inputSel).first();
    await loc.click({ timeout: 3000 });
    await loc.fill('naruto', { timeout: 3000 });
    await loc.press('Enter', { timeout: 3000 });
    await tab.waitForURL((u) => u.href !== before && /naruto/i.test(u.href), { timeout: 5000 }).catch(() => {});
    const after = tab.url();
    if (after !== before && /naruto/i.test(after)) {
      return after.replace(/naruto/gi, '{query}');
    }
    return null;
  } catch {
    return null;
  } finally {
    if (tab) await tab.close().catch(() => {});
  }
}

async function extractDomVideos(page, streams, fallbackReferer) {
  for (const fr of page.frames()) {
    const fUrl = /^https?:\/\//i.test(fr.url()) ? fr.url() : fallbackReferer;
    const urls = await fr.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('video, video source')) {
        for (const raw of [el.currentSrc, el.getAttribute('src'), el.getAttribute('data-src')]) {
          if (!raw) continue;
          try {
            const url = new URL(raw, document.baseURI);
            if (/^https?:$/.test(url.protocol)) out.push({ url: url.href, mime: el.type || '' });
          } catch { /* ignore invalid URLs */ }
        }
      }
      return out;
    }).catch(() => []);
    let fOrigin = '';
    try { fOrigin = new URL(fUrl).origin; } catch { /* ignore */ }
    for (const { url, mime } of urls) {
      if (!isAd(url) && !streams.has(url)) {
        streams.set(url, { url, mime, fromDom: true, headers: { referer: fUrl, origin: fOrigin, 'user-agent': UA }, frameUrl: fUrl });
      }
    }
  }
}

const streamPath = /\.(m3u8|mpd|mp4)(?:[?#]|$)|\/(?:manifest|playlist)(?:[/?#.]|$)|\/master\.txt(?:[?#]|$)/i;
const mediaType = /mpegurl|dash\+xml|video\/mp4/i;

async function waitForPlayer(page, streams) {
  const deadline = Date.now() + 8000;
  const clicked = new Map();
  const playSelectors = ['.jw-icon-display', '.plyr__control--overlaid', 'button[class*="play"]', '.play-btn', 'video'];
  const serverSelector = '.servers-sub .server-item:visible, [data-server-id]:visible, [class*="server"] button:visible';
  let selectedServer = false;
  while (!streams.size && !page.isClosed() && Date.now() < deadline) {
    const pollStarted = Date.now();
    for (const frame of page.frames().reverse()) {
      if (streams.size || Date.now() >= deadline) break;
      const url = frame.url();
      if (!/^https?:\/\//i.test(url) || isAd(url) || clicked.get(frame) === url) continue;
      for (const selector of playSelectors) {
        const trigger = frame.locator(`${selector}:visible`).first();
        if (Date.now() >= deadline || streams.size) break;
        if (!await trigger.isVisible().catch(() => false)) continue;
        const played = await trigger.click({ timeout: Math.max(1, Math.min(300, deadline - Date.now())) })
          .then(() => true, () => false);
        if (played) { clicked.set(frame, url); break; }
      }
    }
    if (!streams.size && !selectedServer && deadline - Date.now() < 6000 && Date.now() < deadline) {
      const server = page.locator(serverSelector).first();
      if (await server.isVisible().catch(() => false)) {
        selectedServer = await server.click({ timeout: Math.max(1, Math.min(300, deadline - Date.now())) })
          .then(() => true, () => false);
      }
    }
    if (!streams.size) await sleep(Math.max(0, Math.min(deadline - Date.now(), pollStarted + 300 - Date.now())));
  }
}

function captureTraffic(page) {
  const streams = new Map(); const apis = []; const pending = new Set();
  const capture = { streams, apis, pending, watch: false };
  const SPA_RE = /\/ajax\/|\/api\/|\/v\d+\//i;
  const recordStream = (req, mime = '') => {
    const url = req.url();
    if (isAd(url)) return;
    let frameUrl = '';
    try { frameUrl = req.frame().url(); } catch { /* frame may have detached */ }
    const previous = streams.get(url);
    if (!/^https?:\/\//i.test(frameUrl)) frameUrl = previous?.frameUrl || page.url();
    streams.set(url, { url, mime: mime || previous?.mime || '', headers: { ...previous?.headers, ...req.headers() }, frameUrl });
  };
  page.on('request', (req) => {
    if (capture.watch && streamPath.test(req.url())) recordStream(req);
  });
  const readResponse = async (res) => {
      try {
        const req = res.request(); const u = res.url();
        const mime = res.headers()['content-type'] || '';
        if (capture.watch && (streamPath.test(u) || mediaType.test(mime))) {
          if (res.ok()) recordStream(req, mime);
        }
        if (isAd(u) || !['fetch', 'xhr'].includes(req.resourceType())) return;
        if (!mime.includes('json') && !SPA_RE.test(u)) return;
        const body = await res.json();
        if (apis.length >= 60 || apis.some((a) => a.url === u && a.method === req.method())) return;
        apis.push({
          method: req.method(), url: u, requestBody: req.postData() || null,
          topLevelKeys: body && typeof body === 'object' ? Object.keys(body).slice(0, 30) : [],
          samplePreview: JSON.stringify(body).slice(0, 600)
        });
      } catch { /* ignore */ }
  };
  page.on('response', (res) => {
    const work = readResponse(res);
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  return capture;
}

async function startCapture(page) {
  const capture = captureTraffic(page);
  if (!interactive) return capture;
  capture.watch = true;
  await page.exposeBinding('recordExtractorCard', ({ frame }, catalog) => {
    if (frame === page.mainFrame() && !capture.catalog) capture.catalog = catalog;
  });
  await page.addInitScript({ content: `
    if (window === window.top) {
      ${[analyzeGrid, detectLazyImgAttr, analyzeFilters, extractTaxonomyFromPage].map(String).join('\n')}
      let learnedCard = false;
      document.addEventListener('click', (event) => {
        const target = event.target;
        if (learnedCard || !event.isTrusted || !(target instanceof Element) || target.closest('header, nav, footer, aside')) return;
        const grid = analyzeGrid(detectLazyImgAttr(), target);
        if (!grid.detectedGrids[0]?.samples.length) return;
        learnedCard = true;
        void window.recordExtractorCard({ pageUrl: location.href, grid, filters: analyzeFilters(), taxonomy: extractTaxonomyFromPage() });
      }, { capture: true });
    }
  ` });
  return capture;
}

async function extractSite(browser, site) {
  const siteDir = path.resolve('sites', site.id);
  const opened = await openWithMirrorFallback(browser, site, startCapture);
  const { context, page, baseUrl, capture } = opened;
  const { streams, apis, pending } = capture;
  try {
    fs.mkdirSync(siteDir, { recursive: true });
    let spaDetected = opened.requiresJsRender;
    const landingUrl = page.url();
    let catalog;
    if (interactive) {
      console.log('INTERACTIVE MODE: Browse to a show/video and press Play in the Firefox window (waiting up to 35s)...');
      const inspectLanding = Promise.all([
        page.evaluate(analyzeGrid, 'src'), page.evaluate(analyzeFilters), page.evaluate(extractTaxonomyFromPage)
      ]).then(([grid, filters, taxonomy]) => ({ pageUrl: landingUrl, grid, filters, taxonomy })).catch(() => null);
      await sleep(35000);
      catalog = capture.catalog || await inspectLanding;
    }
    const landingTaxLinks = interactive ? [] : await page.evaluate(discoverTaxonomyLinks).catch(() => []);
    if (!interactive && !site.searchPath) {
      await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
      const target = await discoverCatalogUrl(page, baseUrl);
      if (target !== page.url()) {
        try {
          spaDetected = await navigate(page, target, true);
          await waitForCatalog(page);
        }
        catch (e) { console.log(`  catalog nav failed: ${String(e.message).split('\n')[0]}`); }
      }
    }
    const emptyGrid = { detectedGrids: [], pagination: null };
    let grid = catalog?.grid || emptyGrid;
    if (!interactive) {
      await lazyScroll(page);
      const lazyAttr = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
      grid = await page.evaluate(analyzeGrid, lazyAttr).catch(() => emptyGrid);
    }
    if (!interactive && (grid.detectedGrids?.[0]?.samples.length || 0) < 4 && page.url() !== landingUrl) {
      console.log('  no grid on catalog page, falling back to baseUrl');
      spaDetected = await navigate(page, landingUrl, true).catch(() => opened.requiresJsRender);
      await waitForCatalog(page);
      await lazyScroll(page);
      const lazyAttr2 = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
      grid = await page.evaluate(analyzeGrid, lazyAttr2).catch(() => grid);
    }
    const pageUrl = interactive ? catalog?.pageUrl || landingUrl : page.url();
    const requiresJsRender = spaDetected;
    writeJson(path.join(siteDir, '1_search_dom.json'), { pageUrl, requiresJsRender, iframes: [], detectedGrids: grid.detectedGrids || [], pagination: grid.pagination ?? null });

    // 2 filters (Stage 1: current page)
    const f = interactive ? catalog?.filters : await page.evaluate(analyzeFilters).catch(() => null);
    const origin = new URL(pageUrl).origin;
    const fg = { ...(f?.filterGroups || {}) };
    const pKeys = new Set(Array.isArray(f?.filterParamKeys) ? f.filterParamKeys : []);
    const formPattern = (filter) => {
      if (!filter?.searchAction || !filter.queryParam) return null;
      const url = new URL(filter.searchAction);
      url.searchParams.set(filter.queryParam, '{query}');
      return url.href.replace('%7Bquery%7D', '{query}');
    };
    let searchUrlPattern = formPattern(f);
    const mergeGroup = (name, opts, param) => {
      if (!opts?.length) return;
      const cur = fg[name] || (fg[name] = []);
      for (const o of opts) if (!cur.some((x) => x.label.toLowerCase() === o.label.toLowerCase())) cur.push(o);
      pKeys.add(param || name.toLowerCase());
    };

    const mergeTaxonomy = (groups) => {
      for (const [name, options] of Object.entries(groups)) mergeGroup(name, options);
    };
    mergeTaxonomy(interactive ? catalog?.taxonomy || {} : await page.evaluate(extractTaxonomyFromPage).catch(() => ({})));
    const taxLinks = interactive ? [] : await page.evaluate(discoverTaxonomyLinks).catch(() => []);
    for (const tUrl of [...new Set([...taxLinks, ...landingTaxLinks])].filter((url) => url !== pageUrl).slice(0, 2)) {
        let tab;
        try {
          tab = await context.newPage();
          tab.on('popup', (pop) => pop.close().catch(() => {}));
          await navigate(tab, tUrl);
          await tab.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
          await clearAdOverlays(tab);
          const f2 = await tab.evaluate(analyzeFilters).catch(() => null);
          searchUrlPattern ||= formPattern(f2);
          mergeTaxonomy(f2?.filterGroups || {});
          for (const key of f2?.filterParamKeys || []) pKeys.add(key);
          mergeTaxonomy(await tab.evaluate(extractTaxonomyFromPage).catch(() => ({})));
        } catch { /* ignore */ } finally {
          if (tab) await tab.close().catch(() => {});
        }
    }

    // Live Search Input Probe if no <form> search action found
    if (!interactive && !searchUrlPattern) {
      searchUrlPattern = await probeLiveSearch(context, pageUrl);
      if (!searchUrlPattern && landingUrl !== pageUrl) searchUrlPattern = await probeLiveSearch(context, landingUrl);
    }
    searchUrlPattern ||= `${origin}/search?keyword={query}`;

    // 3 + 4 watch
    let watchUrl = site.sampleWatchUrl || '';
    const firstHref = grid.detectedGrids?.[0]?.samples?.[0]?.href;
    if (!watchUrl && firstHref) watchUrl = new URL(firstHref, baseUrl).href;
    let watch = { iframes: [], detectedGrids: [] };
    let controls = { audioOptions: [], servers: [], qualities: [] };
    if (interactive) {
      await extractDomVideos(page, streams, page.url());
      watch = await page.evaluate(analyzeWatch, episodeSelectors).catch(() => watch);
      controls = await page.evaluate(analyzeControls).catch(() => controls);
      watchUrl = page.url() !== pageUrl || streams.size || watch.iframes.length || watch.detectedGrids.length ? page.url() : '';
      if (watchUrl) mergeGroup('Tags', await page.evaluate(extractVideoTags).catch(() => []), 'tags');
    } else if (watchUrl) {
      try {
        capture.watch = true;
        await navigate(page, watchUrl);
        await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {});
        mergeGroup('Tags', await page.evaluate(extractVideoTags).catch(() => []), 'tags');
        const st = await page.evaluate(pageState, episodeSelectors).catch(() => ({}));
        if (!st.hasEps && !st.hasPlayer && !streams.size) {
          if (st.cta) {
            console.log(`  two-hop -> ${st.cta}`);
            await navigate(page, st.cta);
          } else {
            await clearAdOverlays(page);
            const button = page.locator('.btn-play:not(a)').or(page.getByRole('button', { name: /^watch( now)?$/i })).first();
            if (await button.isVisible()) await button.click({ timeout: 3000 }).catch(() => {});
          }
        }
        if (!streams.size) await clearAdOverlays(page);
        await waitForPlayer(page, streams);
        await page.waitForSelector(episodeSelectors.join(', '), { timeout: 2000, state: 'attached' }).catch(() => {});
        await extractDomVideos(page, streams, page.url());
        watchUrl = page.url();
        watch = await page.evaluate(analyzeWatch, episodeSelectors).catch(() => watch);
        controls = await page.evaluate(analyzeControls).catch(() => controls);
        mergeGroup('Tags', await page.evaluate(extractVideoTags).catch(() => []), 'tags');
      } catch (e) {
        console.log(`  watch step failed: ${String(e.message).split('\n')[0]}`);
      }
    }
    const episodesCount = watch.detectedGrids?.[0]?.itemCount || 0;
    const singleVideoMode = episodesCount === 0;
    writeJson(path.join(siteDir, '3_watch_dom.json'), { pageUrl: watchUrl, singleVideoMode, iframes: watch.iframes, detectedGrids: watch.detectedGrids, pagination: null });

    const cookies = await context.cookies([watchUrl || pageUrl, ...streams.keys()]).catch(() => []);
    const outStreams = [];
    for (const s of [...streams.values()]) {
      const frameUrl = /^https?:\/\//i.test(s.frameUrl) ? s.frameUrl : watchUrl || pageUrl;
      const h = {
        ...s.headers,
        referer: s.headers.referer || frameUrl,
        origin: s.headers.origin || new URL(frameUrl).origin,
        'user-agent': s.headers['user-agent'] || UA
      };
      const isDash = /\.mpd(?:[?#]|$)/i.test(s.url) || /dash\+xml/i.test(s.mime);
      const isMp4 = /\.mp4(?:[?#]|$)/i.test(s.url) || /video\/mp4/i.test(s.mime);
      const info = isDash ? { deliveryType: 'DASH', variants: [] } : isMp4 ? { deliveryType: 'MP4', variants: [] } :
        await fetchVariants(context, s.url, h) || {
          deliveryType: s.fromDom && !streamPath.test(s.url) && !mediaType.test(s.mime) ? 'MP4' : 'HLS_SINGLE',
          variants: []
        };
      const type = info.deliveryType === 'DASH' ? 'mpd' : info.deliveryType === 'MP4' ? 'mp4' : 'm3u8';
      outStreams.push({ url: s.url, type, deliveryType: info.deliveryType, variants: info.variants, frameUrl, headers: { Referer: h.referer, Origin: h.origin, 'User-Agent': h['user-agent'] } });
    }
    const m = outStreams[0];
    const authNames = ['authorization', 'x-auth-token', 'x-api-key']
      .filter((k) => outStreams.some((s) => streams.get(s.url)?.headers[k]))
      .map((k) => k.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join('-'));
    let qualities = controls.qualities;
    if (!qualities.length) {
      qualities = [...new Set(outStreams.flatMap((s) => s.variants).map((v) => v.resolution.split('x')[1]).filter(Boolean))]
        .sort((a, b) => b - a).map((q) => ({ label: q + 'p' }));
    }
    writeJson(path.join(siteDir, '4_streams.json'), {
      pageUrl: watchUrl,
      origin: m?.headers.Origin || new URL(watchUrl || pageUrl).origin,
      referer: m?.headers.Referer || watchUrl,
      userAgent: UA,
      cookies: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
      streams: outStreams,
      playerControls: { audioOptions: controls.audioOptions, servers: controls.servers, qualities },
      streamRequirements: {
        supportsMultipleStreams: outStreams.length > 1 || outStreams.some((s) => s.variants.length > 1),
        requiresCookies: cookies.length > 0,
        cookieNames: cookies.map((c) => c.name),
        requiresReferer: !!m?.headers.Referer,
        referer: m?.headers.Referer || '',
        origin: m?.headers.Origin || '',
        requiresAuthHeader: authNames.length > 0,
        authHeaders: authNames,
        hasExpiringUrlTokens: outStreams.some((s) => /[?&](token|expires|exp|sig|signature|hash)=/i.test(s.url)),
        storageAuthKeys: []
      }
    });

    // Stage 3: merge per-video card tags & finalize 2_filters.json
    const cardTags = (grid.cardTags || [])
      .filter((t) => t && t.length <= 30 && !/^\d+$/.test(t))
      .map((t) => ({ label: t, value: t.toLowerCase().replace(/\s+/g, '-') }));
    if (cardTags.length) mergeGroup('Tags', cardTags, 'tags');
    const allTagLabels = [...new Set(Object.values(fg).flat().map((o) => o.label))];
    writeJson(path.join(siteDir, '2_filters.json'), {
      siteOrigin: origin, searchUrlPattern,
      filterParamKeys: [...pKeys], forms: f?.forms || [], dropdowns: f?.dropdowns || [],
      inputGroups: f?.inputGroups || [], customDataFilters: f?.customDataFilters || [],
      totalTagsFound: allTagLabels.length, tagsAndCategories: allTagLabels, filterGroups: fg
    });

    await Promise.race([Promise.allSettled([...pending]), sleep(1000)]);
    writeJson(path.join(siteDir, '5_spa_apis.json'), { capturedApis: apis });

    const cardsCount = grid.detectedGrids?.[0]?.samples?.length || 0;
    const filterGroupsCount = Object.keys(fg).length;
    const iframesCount = watch.iframes?.length || 0;
    const streamsCount = outStreams.length;
    const apisCount = apis.length;
    const minCards = interactive && capture.catalog ? 1 : 4;
    const status = cardsCount >= minCards && (streamsCount > 0 || episodesCount > 0 || iframesCount > 0)
      ? 'WORKING'
      : (cardsCount >= minCards ? 'CATALOG_ONLY' : 'BROKEN');

    const idx = repo.sites.findIndex((s) => s.id === site.id);
    if (status === 'BROKEN') {
      if (idx >= 0) repo.sites.splice(idx, 1);
    } else {
      const mirrors = [site.baseUrl, ...(site.mirrors || [])].map((u) => u.replace(/\/$/, '')).filter((u, i, a) => u !== baseUrl && a.indexOf(u) === i);
      const entry = {
        id: site.id, name: site.name, baseUrl, mirrors,
        ...(interactive || repo.sites[idx]?.status ? { status } : {}),
        category: 'anime', language: 'en', version: 1, enabled: true, iconUrl: `${baseUrl}/favicon.ico`,
        files: {
          searchDom: `sites/${site.id}/1_search_dom.json`, filters: `sites/${site.id}/2_filters.json`,
          watchDom: `sites/${site.id}/3_watch_dom.json`, streams: `sites/${site.id}/4_streams.json`, spaApis: `sites/${site.id}/5_spa_apis.json`
        }
      };
      if (idx >= 0) repo.sites[idx] = { ...repo.sites[idx], ...entry, version: (repo.sites[idx].version || 1) + 1 };
      else repo.sites.push(entry);
    }
    repo.updatedAt = new Date().toISOString().slice(0, 10);
    writeJson(repoPath, repo);

    return {
      id: site.id, name: site.name, status, resolvedUrl: baseUrl,
      cardsCount, filterGroupsCount, episodesCount, streamsCount, apisCount,
      error: status === 'BROKEN' ? `insufficient cards (<${minCards})` : null
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function launchFirefox(trrMode) {
  const prefs = trrMode === 3
    ? {
        'network.trr.mode': 3,
        'network.trr.uri': 'https://cloudflare-dns.com/dns-query',
        'network.trr.bootstrapAddress': '1.1.1.1',
        'dom.disable_open_during_load': true
      }
    : {
        'network.trr.mode': 0,
        'dom.disable_open_during_load': true
      };
  return firefox.launch({ headless: false, firefoxUserPrefs: prefs });
}

AD_HOST_SET = await loadAdBlockSet();
const browser = await launchFirefox(3);
let sysBrowser = null;
const results = [];
for (const site of selectedTargets) {
  console.log(`\n=== Extracting ${site.name} ===`);
  try {
    let res;
    try {
      res = await extractSite(browser, site);
    } catch (e) {
      if (e.allUnknownHost) {
        console.log(`  all mirrors hit NS_ERROR_UNKNOWN_HOST on DoH; retrying ${site.name} with system DNS (trr.mode=0)`);
        if (!sysBrowser) sysBrowser = await launchFirefox(0);
        res = await extractSite(sysBrowser, site);
      } else {
        throw e;
      }
    }
    results.push(res);
    console.log(`  [${res.status}] sites/${site.id}/ (cards=${res.cardsCount}, eps=${res.episodesCount}, streams=${res.streamsCount})`);
  } catch (e) {
    const err = String(e.message || e).split('\n')[0];
    console.log(`  [BROKEN] ${site.name}: ${err} - continuing`);
    const idx = repo.sites.findIndex((s) => s.id === site.id);
    if (idx >= 0) {
      repo.sites.splice(idx, 1);
      repo.updatedAt = new Date().toISOString().slice(0, 10);
      writeJson(repoPath, repo);
    }
    results.push({
      id: site.id, name: site.name, status: 'BROKEN', resolvedUrl: null,
      cardsCount: 0, filterGroupsCount: 0, episodesCount: 0, streamsCount: 0, apisCount: 0, error: err
    });
  }
}
await browser.close().catch(() => {});
if (sysBrowser) await sysBrowser.close().catch(() => {});

const report = {
  generatedAt: new Date().toISOString(),
  summary: {
    total: results.length,
    working: results.filter((r) => r.status === 'WORKING').length,
    catalogOnly: results.filter((r) => r.status === 'CATALOG_ONLY').length,
    broken: results.filter((r) => r.status === 'BROKEN').length
  },
  results
};
writeJson(path.resolve('extraction-report.json'), report);
console.log('\n=== EXTRACTION SUMMARY ===');
console.table(results.map(({ id, name, status, cardsCount, filterGroupsCount, episodesCount, streamsCount, apisCount }) => ({
  id, name, status, cards: cardsCount, filters: filterGroupsCount, eps: episodesCount, streams: streamsCount, apis: apisCount
})));
