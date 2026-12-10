import { firefox } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0';
const AD_HOSTS = [
  'imasdk.googleapis.com', 'trialhd.com',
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
const CLOSED_TARGET = /browser has been closed|target closed|target page, context or browser has been closed/i;
const stripHash = (u) => u.split('#')[0];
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
let guided = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--guided' || args[i] === '--interactive') guided = true;
  else if (args[i] === '--site' && !siteId && args[i + 1] && !args[i + 1].startsWith('--')) siteId = args[++i];
  else {
    console.error('Usage: node extract-sites.mjs [--site <id>] [--guided|--interactive]');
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

async function createSession(browser) {
  const context = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, permissions: [] });
  const session = { browser, context, siteHost: '', capture: null };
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
    if (isAd(req.url(), req.resourceType(), session.siteHost)) return route.abort().catch(() => {});
    return route.continue().catch(() => {});
  });
  session.page = await context.newPage();
  session.page.on('popup', (popup) => popup.close().catch(() => {}));
  if (interactive) await installInteractiveCapture(session);
  return session;
}

function checkBrowserOpen({ browser, page }, error) {
  if (browser.isConnected() && !page?.isClosed() && !CLOSED_TARGET.test(String(error?.message || error || ''))) return;
  const e = error instanceof Error ? error : new Error('Firefox window closed');
  e.userClosed = true;
  throw e;
}

async function navigate(page, url, checkStatic = false) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 });
  if (response && response.status() >= 400) throw new Error(`HTTP ${response.status()}`);
  if (!checkStatic || !response) return false;
  const html = await response.text();
  return page.evaluate(checkInitialStaticSpa, html);
}

async function openWithMirrorFallback(session, site) {
  const { context, page } = session;
  const bases = [site.baseUrl, ...(site.mirrors || [])];
  for (const base of bases) {
    const clean = base.replace(/\/$/, '');
    const url = clean + (guided ? '' : site.searchPath || '');
    let siteHost = '';
    try { siteHost = new URL(clean).hostname.toLowerCase(); } catch { /* ignore */ }
    try {
      checkBrowserOpen(session);
      if (page.url() !== 'about:blank') await navigate(page, 'about:blank');
      await context.clearCookies();
      session.siteHost = siteHost;
      const capture = session.capture = captureTraffic(page);
      capture.watch = guided;
      const requiresJsRender = await navigate(page, url, true);
      checkBrowserOpen(session);
      console.log(`  OK ${url}`);
      return { baseUrl: clean, requiresJsRender, capture };
    } catch (e) {
      session.capture?.stop();
      session.capture = null;
      checkBrowserOpen(session, e);
      const msg = String(e.message || e).split('\n')[0];
      console.log(`  FAIL ${url} (${msg}) -> next mirror`);
    }
  }
  throw new Error('all mirrors failed');
}

async function waitForCatalog(page) {
  await Promise.allSettled([
    page.waitForLoadState('networkidle', { timeout: 3500 }),
    page.waitForSelector('mat-card, img[src*="http"]', { state: 'attached', timeout: 2500 })
  ]);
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
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.scrollBy(0, 1200)).catch(() => {});
    await page.waitForTimeout(350);
  }
  await page.waitForTimeout(1200);
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await clearAdOverlays(page);
}

// ---------- in-page analyzers ----------
function discoverCatalogLinks() {
  const stripHash = (u) => u.split('#')[0];
  const scores = new Map([
    ['/filter', 10], ['/browse', 9], ['/catalog', 9], ['/anime', 8], ['/drama', 8],
    ['/movies', 8], ['/series', 8], ['/explore', 7], ['/list', 7],
    ['/show', 6], ['/shows', 6], ['/movie', 6], ['/tv', 5], ['/search', 3], ['/az-list', 2]
  ]);
  const best = new Map();
  for (const href of [location.href, ...[...document.links].map((a) => a.href)]) {
    let u;
    try { u = new URL(stripHash(href), location.href); } catch { continue; }
    if (u.origin !== location.origin) continue;
    let route = u.pathname;
    if (/^\/browse\/(trending|random|popular)\/?$/i.test(route)) {
      u.pathname = '/browse';
      u.search = '';
      route = '/browse';
    }
    if (/^\/browse\/?$/i.test(route) && u.searchParams.get('sort') === 'popularity') u.search = '';
    const score = scores.get(route.replace(/\/+$/, '').toLowerCase());
    if (score) best.set(u.href, score - (u.search ? 0.5 : 0));
  }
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
  const TW_UTIL = /^(flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|group|peer|rounded|overflow|cursor|transition|duration|ease|shadow|border|bg|text|font|leading|tracking|space|gap|col|row|items|justify|self|place|z|opacity|scale|hover|focus|w|h|min|max|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|aspect|object|shrink|grow|transform|select|pointer|inset|top|bottom|left|right|ring|outline|line-clamp)(-.*)?$/;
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
  const { items, strat } = best;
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
  const seen = new Set(); const samples = []; const cardTags = new Set(); const cardLinks = [];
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
    const visibleTags = tagC.length ? [...it.querySelectorAll(tagC.join(', '))]
      .map((n) => n.textContent.trim().replace(/\s+/g, ' ')).filter((tag) => tag && !/^#?\d+$/.test(tag)) : [];
    const isChromeTitle = BAD_TEXT.test(title) || (title === title.toUpperCase() && /^(SIGN|LOG|JOIN|CREATE|VIEW|MORE|ALL|NEXT|PREV|MENU|HOME|NEWS|LIVE|APPS|TAGS)\b/.test(title));
    if (!title || title.length < 2 || isChromeTitle || !href || !thumbnail || seen.has(href)) continue;
    seen.add(href);
    visibleTags.forEach((tag) => cardTags.add(tag));
    if (samples.length < 15) {
      samples.push({ title, href, thumbnail, visibleTags });
      cardLinks.push({ item: it, anchor: a });
    }
  }
  const semanticSelector = sel(items[0]);
  const pathParts = cardLinks.map(({ anchor }) => {
    const url = new URL(anchor.href);
    return (url.hash.startsWith('#/') ? url.hash.slice(1).split('?')[0] : url.pathname).split('/').filter(Boolean).slice(0, -1);
  });
  const prefix = (pathParts[0] || []).filter((part, index, parts) =>
    parts.slice(0, index + 1).every((segment, i) => /^[\w-]+$/.test(segment) && pathParts.every((route) => route[i] === segment)));
  const pathLink = prefix.length ? `a[href*='/${prefix.join('/')}/']` : 'a[href]:has(img, picture, [style*="background-image"])';
  const tag = items[0].localName;
  const direct = cardLinks.length && cardLinks.every(({ item, anchor }) => anchor.parentElement === item);
  const containerSelector = items.every((item) => item.matches(semanticSelector)) &&
    (semanticSelector.includes('.') || tag.includes('-')) ? semanticSelector :
    tag === 'a' ? pathLink : `${tag}:has(${direct ? '> ' : ''}${pathLink}), ${pathLink}`;
  if (prefix.length && linkC.every((selector) => /^a(?:\.[\w-]+)?\[href\]$/.test(selector))) linkC = [pathLink];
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

function taxonomyLabel(el) {
  return (el.textContent.trim() || el.getAttribute('aria-label') || el.getAttribute('title') ||
    el.querySelector('img[alt]')?.getAttribute('alt') || '').trim().replace(/\s+/g, ' ');
}

function isTaxonomyLabel(label) {
  return !!label && !/^(?:#?\d+|all|any|more|view all|browse|drama list|categories|genres|tags|countries|brands|studios)$/i.test(label) &&
    !/broad matches|must match all selected tags/i.test(label);
}

function taxonomyUrl(el) {
  const href = el.matches('a[href]') ? el.getAttribute('href')?.trim() : '';
  if (!href || /^#(?!\/)/.test(href)) return null;
  try {
    const url = new URL(href, document.baseURI);
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch { return null; }
}

function taxonomySection(el) {
  const headingSelector = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
  const childHeading = `:scope > ${headingSelector.split(', ').join(', :scope > ')}`;
  for (let node = el; node.parentElement && node.parentElement !== document.body; node = node.parentElement) {
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      const heading = sibling.matches(headingSelector) ? sibling : sibling.querySelector(childHeading);
      if (heading && !heading.closest('a[href]')) return taxonomyLabel(heading);
    }
  }
  return '';
}

const taxonomyHelpers = [taxonomyLabel, isTaxonomyLabel, taxonomyUrl, taxonomySection].map(String).join('\n');
const inspectTaxonomy = (page, analyzer, watchOnly = false) =>
  page.evaluate(`(() => { ${taxonomyHelpers}\n return (${analyzer})(${watchOnly}); })()`);

function analyzeFilters() {
  const SKIP = new Set(['sm', 'sd', 'em', 'ed']);
  const PLACE = new Set(['year', 'month', 'day', 'default', 'all', 'any']);
  const keyMap = [[/genre/i, 'Genres'], [/countr/i, 'Country'], [/categor/i, 'Categories'], [/^tags?(?:\[\])?$/i, 'Tags'], [/^type$/i, 'Type'], [/status/i, 'Status'], [/rat/i, 'Rating'], [/score/i, 'Score'], [/season/i, 'Season'], [/lang/i, 'Language'], [/sort/i, 'Sort']];
  const label2key = (n) => { for (const [re, k] of keyMap) if (re.test(n)) return k; return n; };
  const clean = (arr) => arr.filter((o) => (isTaxonomyLabel(o.label) || /^\d+$/.test(o.label)) &&
    o.value !== '' && o.value != null && !PLACE.has(o.label.toLowerCase()) && !/^(all|any)\b/i.test(o.label));
  const txt = (e) => e.textContent.trim().replace(/\s+/g, ' ');
  const groups = {}; const paramNames = {};
  const filterControls = new Set();
  const put = (name, opts, param) => {
    const k = label2key(name);
    if (SKIP.has(k) || !opts.length) return;
    const cur = groups[k] || (groups[k] = []);
    for (const o of opts) {
      const existing = cur.find((x) => x.label === o.label && x.value === o.value);
      if (!existing) cur.push({ ...o });
      else existing.url ||= o.url;
    }
    paramNames[k] ||= param || k.toLowerCase();
  };
  // A: selects
  const dropdowns = [];
  document.querySelectorAll('select').forEach((s, i) => {
    const caption = s.labels?.[0]?.textContent || s.getAttribute('aria-label') ||
      s.parentElement?.querySelector('label')?.textContent || s.options[0]?.textContent || '';
    const heading = /\b(type|status|rating|score|season|language|sort|genres?|country)\b/i.exec(caption)?.[0] || '';
    const labels = new Set([...s.options].map((o) => txt(o).toLowerCase()));
    const inferred = [
      ['type', ['tv', 'movie', 'ova']], ['status', ['airing', 'completed', 'upcoming']],
      ['rating', ['g - all ages', 'pg - children']], ['score', ['1', '5', '10']],
      ['season', ['winter', 'spring', 'summer', 'fall']], ['language', ['english', 'japanese']],
      ['sort', ['recently added', 'recently updated']]
    ].find(([, required]) => required.every((label) => labels.has(label)))?.[0];
    const name = s.name || heading.toLowerCase() || inferred || s.id || `select_${i}`;
    if (SKIP.has(name)) return;
    const options = clean([...s.options].filter((o) => !o.disabled &&
      !(heading && txt(o).toLowerCase() === heading.toLowerCase()))
      .map((o) => ({ label: txt(o), value: o.value, url: null })));
    if (!options.length) return;
    dropdowns.push({ name, id: s.id || '', options });
    put(heading || name, options, s.name || heading.toLowerCase() || name);
    if (s.form) filterControls.add(s.form);
  });
  // B: checkbox / radio
  const im = {};
  document.querySelectorAll('input[type=checkbox], input[type=radio]').forEach((inp, i) => {
    const name = inp.name || `input_${i}`;
    if (SKIP.has(name)) return;
    const lbl = (inp.id && document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)) || inp.closest('label') || inp.parentElement;
    (im[name] ||= { name, type: inp.type, options: [] }).options.push({ label: txt(lbl || inp), value: inp.value, url: null });
    if (inp.form) filterControls.add(inp.form);
  });
  const inputGroups = Object.values(im).map((g) => ({ ...g, options: clean(g.options) })).filter((g) => g.options.length);
  inputGroups.forEach((g) => put(g.name, g.options, g.name.replace(/\[\]$/, '')));
  // C: on-page chips
  const cm = {};
  const chips = '[data-genre], [data-tag], [data-id], [data-value], .f-genre-item, [class*="genre"] :is(a, button), [id*="genre"] :is(a, button), .filter-item, [role="option"]';
  document.querySelectorAll(chips + ', form :is(a, button)').forEach((el) => {
    if (el.closest('header, nav, footer, select') || el.tagName === 'OPTION') return;
    if (el.matches('input, label') || el.querySelector('input[type="checkbox"], input[type="radio"]')) return;
    const inGenreSection = /^genres?$/i.test(taxonomySection(el));
    if (!inGenreSection && !el.matches(chips)) return;
    if (!inGenreSection && el.matches('[data-id], [data-value]') &&
        !el.closest('[class*="filter"], [class*="genre"], [role="listbox"], [class*="chip"]')) return;
    const label = taxonomyLabel(el);
    if (!isTaxonomyLabel(label)) return;
    const attr = ['data-value', 'data-genre', 'data-tag', 'data-id'].find((a) => el.hasAttribute(a));
    const url = taxonomyUrl(el) || (el.querySelector('a[href]') && taxonomyUrl(el.querySelector('a[href]')));
    const grp = el.closest('[class*="genre"], [id*="genre"], [class*="filter"], [role="listbox"], ul');
    const isGenre = inGenreSection || el.matches('.f-genre-item, [data-genre]') || !!el.closest('[class*="genre"], [id*="genre"]') ||
      /genre/i.test(url?.pathname || '');
    const name = isGenre ? 'Genres' : (attr === 'data-tag' ? 'Tags' : (grp?.id || [...(grp?.classList || [])][0] || 'Tags'));
    const value = (attr && el.getAttribute(attr)) || url?.searchParams.get('genres') || url?.searchParams.get('genre') ||
      url?.pathname.split('/').filter(Boolean).pop() || label;
    (cm[name] ||= []).push({ label, value, url: url?.href || null });
    const form = el.closest('form');
    if (form) filterControls.add(form);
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
  const filterForm = [...filterControls].sort((a, b) =>
    b.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length -
    a.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length)[0];
  const filterFormAction = filterForm?.hasAttribute('action') ? filterForm.action :
    (filterForm || (/\/filter\/?$/i.test(location.pathname) && Object.keys(groups).length) ? location.origin + location.pathname : null);
  const tags = [...new Set(Object.values(groups).flat().map((o) => o.label))];
  return {
    forms, dropdowns, inputGroups, customDataFilters, filterGroups: groups, filterParamKeys: [...new Set(Object.values(paramNames))],
    tagsAndCategories: tags, totalTagsFound: tags.length,
    searchAction: sf?.action || null, queryParam: qp || null, filterFormAction, filterParamMap: paramNames
  };
}

function discoverTaxonomyLinks() {
  const stripHash = (u) => u.split('#')[0];
  const current = stripHash(location.href);
  const rules = [
    [/^\/filter\/?$/i, 11], [/^\/browse\/?$/i, 10],
    [/^(?:\/browse)?\/(categories|tags|genres|brands|studios|countries|drama-list)\/?$/i, 9]
  ];
  const out = new Map();
  document.querySelectorAll('a[href]').forEach((a) => {
    let u; try { u = new URL(stripHash(a.href), location.href); } catch { return; }
    if (u.origin !== location.origin || u.href === current) return;
    if (/^\/browse\/?$/i.test(u.pathname) && u.searchParams.get('sort') === 'popularity') return;
    let s = 0;
    for (const [re, sc] of rules) if (re.test(u.pathname)) s = Math.max(s, sc);
    if (s && (!out.has(u.href) || out.get(u.href) < s)) out.set(u.href, s);
  });
  return [...out.entries()].sort((a, b) => b[1] - a[1]).map(([href]) => href);
}

function extractTaxonomyFromPage(watchOnly = false) {
  const COUNTRY_RE = /^(south korea|korea|china|japan|thailand|taiwan|hong kong|philippines|india|vietnam|indonesia|usa|uk|other asia)$/i;
  const CAT_RE = /^(anime|movies?|series|ova|3d|drama|tv|shows?|hentai|uncensored|censored)$/i;
  const groups = {};
  const groupFor = (text) => {
    if (/countr/i.test(text)) return 'Country';
    if (/brand/i.test(text)) return 'Brands';
    if (/studio/i.test(text)) return 'Studios';
    if (/genre/i.test(text)) return 'Genres';
    if (/tag/i.test(text)) return 'Tags';
    if (/categor/i.test(text)) return 'Categories';
    return null;
  };
  const sectionGroup = (el) => {
    const title = taxonomySection(el);
    return /^(categories\s*(?:&|and)\s*tags|categories|genres|tags|brands|studios|country|countries)$/i.test(title) ? groupFor(title) : null;
  };
  const classes = '[class*="tag"], [class*="genre"], [class*="categor"], [class*="country"], [class*="brand"], [class*="studio"]';
  document.querySelectorAll(watchOnly ? 'a[href]' : 'a[href], [class*="chip"], [role="tab"], [role="option"]').forEach((el) => {
    if (el.closest(watchOnly ? 'header, nav, footer' : 'footer, aside')) return;
    const label = taxonomyLabel(el).replace(/\s*\(\d+\)$/, '').trim();
    if (!isTaxonomyLabel(label)) return;
    const url = taxonomyUrl(el);
    const route = url?.hash.startsWith('#/') ? url.hash.slice(1).split('?')[0] : url?.pathname;
    const slug = /\/(tags?|genres?|category|categories|country|countries|brands?|studios?)\/([^/]+)/i.exec(route || '');
    const classGroup = groupFor(el.closest(classes)?.getAttribute('class') || '');
    const linkedGroup = slug && groupFor(slug[1]);
    const param = url && [...url.searchParams.keys()].find((key) => /^(genres?|tags?|category|country|brand|studio)(?:\[\])?$/i.test(key));
    let group = linkedGroup || (param && groupFor(param)) || classGroup;
    if (watchOnly) {
      if (!url || !['Genres', 'Tags', 'Categories'].includes(group)) return;
      group = 'Tags';
    } else {
      group ||= el.closest('header, nav') ? null : sectionGroup(el);
      if (COUNTRY_RE.test(label) && (group || el.closest('nav'))) group = 'Country';
      if (!group && CAT_RE.test(label) && (el.closest('nav') || /\/drama-list/i.test(route || ''))) group = 'Categories';
      if (!group || (el.matches('a[href]') && !url)) return;
    }
    const value = el.getAttribute('data-value') || (param && url.searchParams.get(param)) ||
      slug?.[2] || route?.split('/').filter(Boolean).pop() ||
      label.toLowerCase().replace(/\s+/g, '-');
    const options = (groups[group] ||= []);
    if (!options.some((item) => item.label === label && item.url === (url?.href || null))) {
      options.push({ label, value, url: url?.href || null });
    }
  });
  return watchOnly ? groups.Tags || [] : groups;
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
  '.ss-list a.ssl-item', '.ep-item', 'a[data-number]', 'button[data-ep]',
  '[class*="episode"] a[href*="?ep="]', '[class*="episode"] a[href*="/episode"]',
  '[class*="episode-list"] a[href]', '[class*="episode-list"] button', '[class*="episodes"] a[href]',
  '[class*="episodes"] button', 'a[href*="?ep="], a[href*="&ep="]', 'a[href*="/episode"]'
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
  const BADF = /imasdk\.googleapis\.com|trialhd\.com|nappyonsetstiffness|doubleclick|googlesyndication|acscdn|popads/i;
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

async function discoverCatalogUrl(page) {
  const links = await page.evaluate(discoverCatalogLinks).catch(() => []);
  if (!links.length) return stripHash(page.url());
  console.log(`  catalog candidates: ${links.slice(0, 3).map((l) => `${l.href} (${l.score})`).join(', ')}`);
  return links[0].href;
}

function discoverSearchLink() {
  for (const link of document.links) {
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/^\/search\/?$/i.test(url.pathname)) continue;
    const param = [...url.searchParams.keys()].find((key) => /^(keyword|q|query|s|search)$/i.test(key)) || 'keyword';
    url.hash = '';
    url.searchParams.set(param, '{query}');
    return url.href.replace('%7Bquery%7D', '{query}');
  }
  return null;
}

async function probeLiveSearch(page, pageUrl) {
  try {
    if (stripHash(page.url()) !== stripHash(pageUrl)) await navigate(page, pageUrl);
    await clearAdOverlays(page);
    const inputSel = await page.evaluate(() => {
      const candidates = ['input[type="search"], input[placeholder*="search" i], input[name*="search" i], input[aria-label*="search" i]', 'header input[type="text"], nav input[type="text"], input[role="searchbox"]'];
      const vis = candidates.flatMap((selector) => [...document.querySelectorAll(selector)])
        .find((i) => !i.disabled && !i.readOnly && i.offsetWidth > 0 && i.offsetHeight > 0 &&
          getComputedStyle(i).visibility === 'visible' && !/email|password|user/i.test(i.name + i.type + i.placeholder));
      if (!vis) return null;
      vis.setAttribute('data-ani-search-probe', '1');
      return 'input[data-ani-search-probe="1"]';
    }).catch(() => null);
    if (!inputSel) return null;
    const before = stripHash(page.url());
    const loc = page.locator(inputSel).first();
    await loc.fill('naruto', { timeout: 3000 });
    await loc.press('Enter', { timeout: 3000 });
    await page.waitForURL((u) => stripHash(u.href) !== before && /naruto/i.test(stripHash(u.href)),
      { timeout: 3000, waitUntil: 'domcontentloaded' }).catch(() => {});
    const after = stripHash(page.url());
    if (after !== before && /naruto/i.test(after)) {
      return after.replace(/naruto/gi, '{query}');
    }
    return null;
  } catch {
    return null;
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
const episodeListApi = /\/episodes?\/list(?:[/?#]|$)/i;
const iconApiHost = /(?:^|\.)(?:iconify\.design|simplesvg\.com|unisvg\.com)$/i;

function countInitialEpisodes({ source, selectors }) {
  const doc = new DOMParser().parseFromString(source, 'text/html');
  for (const selector of selectors) {
    const count = [...doc.querySelectorAll(selector)].filter((el) => !el.closest('header, nav, footer, aside')).length;
    if (count) return count;
  }
  return 0;
}

async function waitForPlayer(page, streams) {
  const started = Date.now();
  const deadline = started + 5000;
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
    if (!streams.size && !selectedServer && Date.now() >= started + 2000 && Date.now() < deadline) {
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
  const capture = { streams, apis, pending, watch: false, watchDocument: null, watchFetch: false, episodeApi: false };
  const SPA_RE = /\/ajax\/|\/api\/|\/v\d+\//i;
  const recordStream = (req, mime = '') => {
    const url = req.url();
    if (isAd(url)) return;
    let frameUrl = '';
    try { frameUrl = req.frame().url(); } catch { /* frame may have detached */ }
    const previous = streams.get(url);
    if (!/^https?:\/\//i.test(frameUrl)) frameUrl = previous?.frameUrl || page.url();
    streams.set(url, { url, mime: mime || previous?.mime || '', headers: { ...previous?.headers, ...req.headers() }, frameUrl,
      cookieHeader: req.headerValue('cookie').catch(() => null) });
  };
  const onRequest = (req) => {
    if (capture.watch && streamPath.test(req.url())) recordStream(req);
  };
  const readResponse = async (res) => {
      try {
        const req = res.request(); const u = res.url();
        const mime = res.headers()['content-type'] || '';
        if (capture.watch && (streamPath.test(u) || mediaType.test(mime))) {
          if (res.ok()) recordStream(req, mime);
        }
        if (isAd(u) || iconApiHost.test(new URL(u).hostname)) return;
        const resourceType = req.resourceType();
        if (capture.watch && resourceType === 'document' && res.ok() && req.frame() === page.mainFrame()) {
          capture.watchDocument = res;
        }
        if (!['fetch', 'xhr'].includes(resourceType)) return;
        const isEpisodeList = episodeListApi.test(new URL(u).pathname);
        if (capture.watch && res.ok() && req.frame() === page.mainFrame()) {
          capture.watchFetch = true;
          capture.episodeApi ||= isEpisodeList;
        }
        if (!mime.includes('json') && !SPA_RE.test(u) && !isEpisodeList) return;
        const body = await res.json().catch(async () => isEpisodeList ? (await res.text()).slice(0, 600) : undefined);
        if (body === undefined) return;
        if (apis.length >= 60 || apis.some((a) => a.url === u && a.method === req.method())) return;
        apis.push({
          method: req.method(), url: u, requestBody: req.postData() || null,
          topLevelKeys: body && typeof body === 'object' ? Object.keys(body).slice(0, 30) : [],
          samplePreview: JSON.stringify(body).slice(0, 600)
        });
      } catch { /* ignore */ }
  };
  const onResponse = (res) => {
    const work = readResponse(res);
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  capture.stop = () => {
    page.off('request', onRequest);
    page.off('response', onResponse);
  };
  return capture;
}

async function installInteractiveCapture(session) {
  const { page } = session;
  await page.exposeBinding('recordExtractorCard', ({ frame }, catalog) => {
    if (frame === page.mainFrame() && session.capture && !session.capture.catalog) session.capture.catalog = catalog;
  });
  await page.addInitScript({ content: `
    if (window === window.top) {
      ${taxonomyHelpers}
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
}

async function extractSite(session, site) {
  const siteDir = path.resolve('sites', site.id);
  const { context, page } = session;
  const opened = await openWithMirrorFallback(session, site);
  const { baseUrl, capture } = opened;
  const { streams, apis, pending } = capture;
  try {
    fs.mkdirSync(siteDir, { recursive: true });
    let spaDetected = opened.requiresJsRender;
    const landingUrl = page.url();
    let catalog;
    if (interactive) {
      console.log('INTERACTIVE MODE: Browse to a show/video and press Play in the Firefox window (waiting up to 35s)...');
      const inspectLanding = Promise.all([
        page.evaluate(analyzeGrid, 'src'), inspectTaxonomy(page, analyzeFilters), inspectTaxonomy(page, extractTaxonomyFromPage)
      ]).then(([grid, filters, taxonomy]) => ({ pageUrl: landingUrl, grid, filters, taxonomy })).catch(() => null);
      await page.waitForTimeout(35000);
      catalog = capture.catalog || await inspectLanding;
    } else {
      await waitForCatalog(page);
    }
    const landingTaxLinks = interactive ? [] : await page.evaluate(discoverTaxonomyLinks).catch(() => []);
    const landingSearchLink = interactive ? null : await page.evaluate(discoverSearchLink).catch(() => null);
    if (!interactive && !site.searchPath) {
      const target = await discoverCatalogUrl(page);
      if (stripHash(target) !== stripHash(page.url())) {
        try {
          spaDetected = await navigate(page, target, true);
          await waitForCatalog(page);
        } catch (e) {
          checkBrowserOpen(session, e);
          console.log(`  catalog nav failed: ${String(e.message).split('\n')[0]}`);
        }
      }
    }
    const emptyGrid = { detectedGrids: [], pagination: null };
    let grid = catalog?.grid || emptyGrid;
    if (!interactive) {
      await lazyScroll(page);
      const lazyAttr = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
      grid = await page.evaluate(analyzeGrid, lazyAttr).catch(() => emptyGrid);
    }
    const onMainBrowse = /^\/browse\/?$/i.test(new URL(page.url()).pathname);
    if (!interactive && !onMainBrowse && (grid.detectedGrids?.[0]?.samples.length || 0) < 4 && stripHash(page.url()) !== stripHash(landingUrl)) {
      console.log('  no grid on catalog page, falling back to baseUrl');
      spaDetected = await navigate(page, landingUrl, true).catch(() => opened.requiresJsRender);
      await waitForCatalog(page);
      await lazyScroll(page);
      const lazyAttr2 = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
      grid = await page.evaluate(analyzeGrid, lazyAttr2).catch(() => grid);
    }
    checkBrowserOpen(session);
    const pageUrl = stripHash(interactive ? catalog?.pageUrl || landingUrl : page.url());
    const requiresJsRender = spaDetected;
    writeJson(path.join(siteDir, '1_search_dom.json'), { pageUrl, requiresJsRender, iframes: [], detectedGrids: grid.detectedGrids || [], pagination: grid.pagination ?? null });

    // 2 filters (Stage 1: current page)
    const f = interactive ? catalog?.filters : await inspectTaxonomy(page, analyzeFilters).catch(() => null);
    const origin = new URL(pageUrl).origin;
    const fg = { ...(f?.filterGroups || {}) };
    const pKeys = new Set(Array.isArray(f?.filterParamKeys) ? f.filterParamKeys : []);
    const filterParamMap = { ...f?.filterParamMap };
    let filterFormAction = f?.filterFormAction || null;
    const formPattern = (filter) => {
      if (!filter?.searchAction || !filter.queryParam) return null;
      const url = new URL(filter.searchAction);
      url.searchParams.set(filter.queryParam, '{query}');
      return url.href.replace('%7Bquery%7D', '{query}');
    };
    let searchUrlPattern = formPattern(f);
    if (!interactive && !searchUrlPattern) {
      searchUrlPattern = await page.evaluate(discoverSearchLink).catch(() => null) || landingSearchLink;
    }
    const mergeGroup = (name, opts, param) => {
      if (!opts?.length) return;
      const cur = fg[name] || (fg[name] = []);
      for (const o of opts) {
        const sameLabel = (x) => x.label.toLowerCase() === o.label.toLowerCase();
        if (cur.some((x) => sameLabel(x) && (o.url ? x.url === o.url : x.value === o.value || x.url))) continue;
        const unlinked = o.url && cur.find((x) => sameLabel(x) && x.value === o.value && !x.url);
        if (unlinked) unlinked.url = o.url;
        else cur.push(o);
      }
      pKeys.add(param || name.toLowerCase());
    };

    const mergeTaxonomy = (groups) => {
      for (const [name, options] of Object.entries(groups)) mergeGroup(name, options);
    };
    mergeTaxonomy(interactive ? catalog?.taxonomy || {} : await inspectTaxonomy(page, extractTaxonomyFromPage).catch(() => ({})));
    if (!interactive && Object.values(fg).flat().length < 8) {
      const taxLinks = await page.evaluate(discoverTaxonomyLinks).catch(() => []);
      const current = new URL(pageUrl);
      const tUrl = [...taxLinks, ...landingTaxLinks].map(stripHash).find((url) => {
        const candidate = new URL(url);
        return candidate.pathname !== current.pathname || candidate.search !== current.search;
      });
      if (tUrl) {
        try {
          await navigate(page, tUrl);
          await waitForCatalog(page);
          await lazyScroll(page);
          const f2 = await inspectTaxonomy(page, analyzeFilters).catch(() => null);
          searchUrlPattern ||= formPattern(f2) || await page.evaluate(discoverSearchLink).catch(() => null);
          filterFormAction ||= f2?.filterFormAction;
          for (const [name, param] of Object.entries(f2?.filterParamMap || {})) filterParamMap[name] ||= param;
          mergeTaxonomy(f2?.filterGroups || {});
          for (const key of f2?.filterParamKeys || []) pKeys.add(key);
          mergeTaxonomy(await inspectTaxonomy(page, extractTaxonomyFromPage).catch(() => ({})));
        } catch (e) {
          checkBrowserOpen(session, e);
        }
      }
    }
    checkBrowserOpen(session);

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
      watchUrl = stripHash(page.url()) !== pageUrl || streams.size || watch.iframes.length || watch.detectedGrids.length ? page.url() : '';
      if (watchUrl) mergeGroup('Tags', await inspectTaxonomy(page, extractTaxonomyFromPage, true).catch(() => []), 'tags');
    } else if (watchUrl) {
      try {
        capture.watch = true;
        await navigate(page, watchUrl);
        await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {});
        mergeGroup('Tags', await inspectTaxonomy(page, extractTaxonomyFromPage, true).catch(() => []), 'tags');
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
        mergeGroup('Tags', await inspectTaxonomy(page, extractTaxonomyFromPage, true).catch(() => []), 'tags');
      } catch (e) {
        checkBrowserOpen(session, e);
        console.log(`  watch step failed: ${String(e.message).split('\n')[0]}`);
      }
    }
    const episodesCount = watch.detectedGrids?.[0]?.itemCount || 0;
    await Promise.race([Promise.allSettled([...pending]), sleep(1000)]);
    const staticEpisodes = episodesCount && capture.watchFetch && capture.watchDocument ?
      await Promise.race([
        capture.watchDocument.text().then((source) =>
          page.evaluate(countInitialEpisodes, { source, selectors: episodeSelectors })).catch(() => null),
        sleep(1000).then(() => null)
      ]) : null;
    const requiresJsEpisodes = !!watchUrl && (capture.episodeApi ||
      apis.some((api) => episodeListApi.test(new URL(api.url).pathname)) ||
      (staticEpisodes !== null && episodesCount > staticEpisodes));
    const singleVideoMode = episodesCount === 0 && !requiresJsEpisodes;
    checkBrowserOpen(session);
    writeJson(path.join(siteDir, '3_watch_dom.json'), { pageUrl: watchUrl, singleVideoMode, requiresJsEpisodes,
      iframes: watch.iframes.filter((iframe) => !isAd(iframe.src)), detectedGrids: watch.detectedGrids, pagination: null });

    const cookies = await context.cookies([watchUrl || pageUrl, ...streams.keys()]).catch(() => []);
    const outStreams = [];
    for (const s of [...streams.values()]) {
      checkBrowserOpen(session);
      const frameUrl = /^https?:\/\//i.test(s.frameUrl) ? s.frameUrl : watchUrl || pageUrl;
      const h = {
        ...s.headers,
        referer: s.headers.referer || frameUrl,
        origin: s.headers.origin || new URL(frameUrl).origin,
        'user-agent': s.headers['user-agent'] || UA
      };
      const streamCookies = await s.cookieHeader ?? (await context.cookies(s.url).catch(() => []))
        .map((c) => `${c.name}=${c.value}`).join('; ');
      if (streamCookies) h.cookie = streamCookies;
      const isDash = /\.mpd(?:[?#]|$)/i.test(s.url) || /dash\+xml/i.test(s.mime);
      const isMp4 = /\.mp4(?:[?#]|$)/i.test(s.url) || /video\/mp4/i.test(s.mime);
      const info = isDash ? { deliveryType: 'DASH', variants: [] } : isMp4 ? { deliveryType: 'MP4', variants: [] } :
        await fetchVariants(context, s.url, h) || {
          deliveryType: s.fromDom && !streamPath.test(s.url) && !mediaType.test(s.mime) ? 'MP4' : 'HLS_SINGLE',
          variants: []
        };
      const type = info.deliveryType === 'DASH' ? 'mpd' : info.deliveryType === 'MP4' ? 'mp4' : 'm3u8';
      outStreams.push({ url: s.url, type, deliveryType: info.deliveryType, variants: info.variants, frameUrl,
        headers: { Referer: h.referer, Origin: h.origin, 'User-Agent': h['user-agent'], Cookie: streamCookies } });
    }
    checkBrowserOpen(session);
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

    capture.stop();
    if (!interactive && !searchUrlPattern) {
      searchUrlPattern = await probeLiveSearch(page, pageUrl);
      checkBrowserOpen(session);
      if (!searchUrlPattern && stripHash(landingUrl) !== pageUrl) searchUrlPattern = await probeLiveSearch(page, landingUrl);
    }
    checkBrowserOpen(session);
    searchUrlPattern ||= `${origin}/search?keyword={query}`;

    // Stage 3: merge per-video card tags & finalize 2_filters.json
    const cardTags = (grid.cardTags || [])
      .filter((t) => t && t.length <= 30 && isTaxonomyLabel(t))
      .map((t) => ({ label: t, value: t.toLowerCase().replace(/\s+/g, '-'), url: null }));
    if (cardTags.length) mergeGroup('Tags', cardTags, 'tags');
    const allTagLabels = [...new Set(Object.values(fg).flat().map((o) => o.label))];
    writeJson(path.join(siteDir, '2_filters.json'), {
      siteOrigin: origin, searchUrlPattern,
      filterParamKeys: [...pKeys], filterFormAction: filterFormAction || null, filterParamMap,
      forms: f?.forms || [], dropdowns: f?.dropdowns || [],
      inputGroups: f?.inputGroups || [], customDataFilters: f?.customDataFilters || [],
      totalTagsFound: allTagLabels.length, tagsAndCategories: allTagLabels, filterGroups: fg
    });

    await Promise.race([Promise.allSettled([...pending]), sleep(1000)]);
    checkBrowserOpen(session);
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
  } catch (e) {
    checkBrowserOpen(session, e);
    throw e;
  } finally {
    capture.stop();
    session.capture = null;
  }
}

// ---------- Guided inspector (--guided) ----------
function hudBoot() {
  if (window.top !== window || window.__aniHudBooted) return;
  window.__aniHudBooted = true;
  const start = () => {
    if (document.getElementById('__anihud')) return;
    const root = document.createElement('div');
    root.id = '__anihud';
    root.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;width:340px;font:13px/1.35 system-ui,sans-serif;color:#fff;background:rgba(17,24,39,.94);border:1px solid #4b5563;border-radius:10px;padding:10px;box-shadow:0 6px 24px rgba(0,0,0,.45)';
    (document.body || document.documentElement).appendChild(root);
    let st = null; let last = '';
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const btn = (act, label, on) => `<button data-act="${act}" style="margin:3px 4px 0 0;padding:5px 9px;border:0;border-radius:6px;cursor:pointer;font:600 12px system-ui;color:#fff;background:${on === true ? '#16a34a' : on === false ? '#4b5563' : '#2563eb'}">${esc(label)}</button>`;
    const render = () => {
      if (!st) return;
      const key = JSON.stringify(st);
      if (key === last) return;
      last = key;
      root.innerHTML = `<div style="font-weight:700">${esc(st.title)}</div><div style="opacity:.85;margin:3px 0">${esc(st.prompt)}</div>` +
        `<div style="margin:4px 0;padding:3px 6px;background:rgba(0,0,0,.45);border-radius:5px">${esc(st.summary)}</div>` +
        (st.msg ? `<div style="color:#fde68a;margin:3px 0">${esc(st.msg)}</div>` : '') +
        `<div>${st.buttons.map((b) => btn(b.act, b.label, b.on)).join('')}</div>`;
    };
    const refresh = async () => { try { st = await window.__hudState(); render(); } catch { /* binding not ready yet */ } };
    root.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      try { st = await window.__hudAct(b.dataset.act); last = ''; render(); } catch { /* ignore */ }
    }, true);
    const swallow = (e) => {
      if (!st || !st.intercept || !(e.target instanceof Element) || root.contains(e.target)) return false;
      e.stopImmediatePropagation();
      return true;
    };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) document.addEventListener(type, swallow, true);
    document.addEventListener('click', (e) => {
      if (!swallow(e)) return;
      e.preventDefault();
      document.querySelectorAll('[data-hud-target]').forEach((n) => n.removeAttribute('data-hud-target'));
      e.target.setAttribute('data-hud-target', '1');
      window.__hudClick().then(refresh).catch(() => {});
    }, true);
    setInterval(refresh, 800);
    refresh();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
}

function guidedFilter() {
  const t = document.querySelector('[data-hud-target]');
  if (!t) return null;
  const txt = (e) => (e?.textContent || '').trim().replace(/\s+/g, ' ');
  const PLACE = /^(all|any|default|year|month|day)$/i;
  const NAMED = [[/genre/i, 'Genres'], [/countr/i, 'Country'], [/categor/i, 'Categories'], [/brand/i, 'Brands'], [/studio/i, 'Studios'],
    [/^tags?$/i, 'Tags'], [/^type$/i, 'Type'], [/status/i, 'Status'], [/rat/i, 'Rating'], [/score/i, 'Score'], [/season/i, 'Season'],
    [/lang/i, 'Language'], [/sort/i, 'Sort']];
  const norm = (n) => { const s = (n || '').replace(/[:*]+$/, '').trim(); for (const [re, k] of NAMED) if (re.test(s)) return k; return s; };
  const dropdown = t.closest('select') || (t.matches('option') ? t.parentElement : null);
  if (dropdown) {
    const caption = txt(dropdown.labels?.[0] || dropdown.closest('label') || dropdown.previousElementSibling);
    const group = norm(caption && caption.length <= 30 ? caption : (dropdown.name || dropdown.id || taxonomySection(dropdown) || 'Select'));
    const options = [...dropdown.options].filter((o) => !o.disabled && o.value !== '')
      .map((o) => ({ label: txt(o), value: o.value, url: null }))
      .filter((o) => o.label && !PLACE.test(o.label) && o.label.toLowerCase() !== group.toLowerCase());
    return { kind: 'select', group, param: dropdown.name || dropdown.id || group.toLowerCase(), id: dropdown.id || '', options };
  }
  const el = t.closest('a[href], button, input, [role="option"], label') || t;
  const itemSel = 'a[href], button, input[type="checkbox"], input[type="radio"], [role="option"], label';
  const elInChrome = !!el.closest('header, footer');
  let container = null; let items = [];
  for (let c = el.parentElement, d = 0; c && c !== document.body && d < 6; c = c.parentElement, d++) {
    if (!c.matches('div, ul, ol, nav, section, form, fieldset, dl, [role="listbox"], [role="group"]')) continue;
    const list = [...c.querySelectorAll(itemSel)].filter((n) => n.tagName === el.tagName && !n.closest('select') &&
      (elInChrome || !n.closest('header, footer')));
    if (list.length >= 3) { container = c; items = list; break; }
  }
  if (!container) return { error: 'Could not find a group of >= 3 sibling filter items around that click.' };
  const options = []; const seen = new Set(); let param = '';
  for (const it of items) {
    const inp = it.matches('input') ? it : it.querySelector('input');
    const label = (it.matches('input') ? txt(it.labels?.[0] || it.parentElement) : txt(it)) || it.getAttribute('aria-label') || it.getAttribute('title') || '';
    if (!label || label.length > 40 || PLACE.test(label) || !isTaxonomyLabel(label) || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    const link = it.matches('a[href]') ? it : it.querySelector('a[href]');
    const url = link ? taxonomyUrl(link) : null;
    const attr = ['data-value', 'data-genre', 'data-tag', 'data-id'].find((a) => it.hasAttribute(a));
    let value = attr ? it.getAttribute(attr) : (inp?.value || '');
    if (!value && url) {
      const keys = [...url.searchParams.keys()];
      if (keys.length) { const k = keys[keys.length - 1]; value = url.searchParams.get(k); param ||= k.replace(/\[\]$/, ''); }
      else value = url.pathname.split('/').filter(Boolean).pop() || '';
    }
    if (inp?.name) param ||= inp.name.replace(/\[\]$/, '');
    options.push({ label, value: value || label, url: url?.href || null });
  }
  if (!options.length) return { error: 'No usable filter labels found in that group.' };
  const heading = taxonomySection(container);
  const urls = options.map((o) => o.url || '').join(' ');
  const fallback = /\/genres?\b/i.test(urls) ? 'Genres' : /\/tags?\b/i.test(urls) ? 'Tags' : /\/categor/i.test(urls) ? 'Categories' : /\/countr/i.test(urls) ? 'Country' : 'Tags';
  const group = norm(heading && heading.length <= 30 ? heading : fallback) || fallback;
  return { kind: 'group', group, param: param || group.toLowerCase(), options };
}

function guidedEpisode() {
  const t = document.querySelector('[data-hud-target]');
  if (!t) return null;
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const okClass = (c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28 && !/\d{3,}/.test(c) && !/[:\[\]\/]/.test(c);
  const sel = (el) => { const c = [...el.classList].find(okClass); return el.tagName.toLowerCase() + (c ? '.' + c : ''); };
  const hrefOf = (x) => x.getAttribute('href') || x.querySelector('a[href]')?.getAttribute('href') || '';
  let best = null;
  const start = t.closest('a[href], button, li, [data-number], [data-ep]') || t;
  for (let c = start, d = 0; c && c.parentElement && c !== document.body && d < 5; c = c.parentElement, d++) {
    const p = c.parentElement; const k = sel(c);
    const items = [...p.children].filter((x) => sel(x) === k && !x.closest('header, nav, footer'));
    if (items.length >= 3 && items.some((x) => /\d/.test(x.textContent) || x.hasAttribute('data-number') || x.hasAttribute('data-ep'))) {
      best = { p, k, items }; break;
    }
  }
  if (!best) return { error: 'Could not find a repeating episode list (>= 3 siblings) around that click.' };
  const { p, k, items } = best;
  const epLinks = items.every((x) => /[?&]ep=/i.test(hrefOf(x)));
  const containerSelector = epLinks ? 'a[href*="?ep="], a[href*="&ep="]' : (k.includes('.') ? `${sel(p)} > ${k}` : `${sel(p)} > ${k}`);
  const seen = new Set(); const samples = [];
  for (const x of items) {
    const href = abs(hrefOf(x));
    const title = (x.getAttribute('title') || x.querySelector('.ep-name, .e-dynamic-name')?.textContent || x.textContent).trim().replace(/\s+/g, ' ');
    const key = href || title;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    samples.push({ title, href, thumbnail: null, visibleTags: [] });
    if (samples.length >= 15) break;
  }
  const requiresJs = items.every((x) => !hrefOf(x) || /^(#|javascript)/i.test(hrefOf(x)));
  return {
    requiresJs,
    grid: {
      containerSelector, itemCount: items.length,
      jsoupSelectors: {
        linkSelector: epLinks ? containerSelector : (items[0].tagName === 'A' ? k : `${k} a[href]`),
        titleSelector: '.ep-name, .e-dynamic-name, [title]',
        image: { selector: null, attribute: null, sampleUrl: null },
        visibleTagsSelector: null
      },
      samples
    }
  };
}

const gctx = { cur: null };
async function installGuidedHud(session) {
  const { page, context } = session;
  await page.exposeBinding('__hudState', ({ frame }) => (frame === page.mainFrame() && gctx.cur ? gctx.cur.hudState() : null));
  await page.exposeBinding('__hudAct', async ({ frame }, act) => (frame === page.mainFrame() && gctx.cur ? gctx.cur.act(act) : null));
  await page.exposeBinding('__hudClick', async ({ frame }) => { if (frame === page.mainFrame() && gctx.cur) await gctx.cur.click(); });
  await context.addInitScript(hudBoot);
}

async function runGuided(session, site) {
  const { context, page, browser } = session;
  const siteDir = path.resolve('sites', site.id);
  fs.mkdirSync(siteDir, { recursive: true });
  const st = { step: 0, pick: false, msg: '', single: false };
  const data = { grid: null, gridUrl: '', groups: {}, paramMap: {}, dropdowns: [], custom: [], history: [], filterSnap: null, episode: null };
  const closedError = () => Object.assign(new Error('Firefox window closed'), { userClosed: true });
  const closed = new Promise((_, reject) => {
    page.once('close', () => reject(closedError()));
    browser.once('disconnected', () => reject(closedError()));
  });
  closed.catch(() => {});
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const opened = await openWithMirrorFallback(session, site);
  const { baseUrl, capture } = opened;
  const { streams, apis, pending } = capture;
  let busy = false;

  const STEPS = [
    { title: 'Step 1/4: Catalog Page', prompt: 'Navigate to the catalog, turn Pick Card Mode ON, then click 1 anime/movie card.' },
    { title: 'Step 2/4: Filters', prompt: 'Turn capture ON, then click a dropdown, or one filter/tag link per group.' },
    { title: 'Step 3/4: Episodes', prompt: 'Open a watch page, turn Pick ON and click Episode 1 (or choose Single Video).' },
    { title: 'Step 4/4: Stream', prompt: 'Press Play / choose Sub, Dub or a server. Streams are sniffed live. Then Save & Finish.' }
  ];
  const filterOptionCount = () => Object.values(data.groups).reduce((n, g) => n + g.length, 0);
  const hudState = () => {
    const g = data.grid?.detectedGrids?.[0];
    const buttons = [];
    if (st.step === 0) buttons.push({ act: 'toggle', label: `Pick Card Mode: ${st.pick ? 'ON' : 'OFF'}`, on: st.pick }, { act: 'next', label: 'Next: Filters \u2192' });
    if (st.step === 1) buttons.push({ act: 'toggle', label: `Capture Filter Clicks: ${st.pick ? 'ON' : 'OFF'}`, on: st.pick },
      { act: 'undo', label: 'Undo Last Group' }, { act: 'next', label: 'Next: Episodes \u2192' });
    if (st.step === 2) buttons.push({ act: 'toggle', label: `Pick Episode 1: ${st.pick ? 'ON' : 'OFF'}`, on: st.pick },
      { act: 'single', label: 'Single Video (No Episodes)' }, { act: 'next', label: 'Next: Stream \u2192' });
    if (st.step === 3) buttons.push({ act: 'finish', label: 'Save & Finish' });
    return {
      title: STEPS[st.step].title, prompt: STEPS[st.step].prompt, msg: st.msg, buttons,
      intercept: st.pick && st.step < 3,
      summary: `Cards: ${g?.itemCount || 0} | Filters: ${Object.keys(data.groups).length} groups / ${filterOptionCount()} | Eps: ${data.episode?.grid?.itemCount || 0} | Streams: ${streams.size}`
    };
  };

  const snapshotFilters = async () => {
    data.filterSnap = await inspectTaxonomy(page, analyzeFilters).catch(() => data.filterSnap);
  };
  const mergeOptions = (name, options, param) => {
    const cur = data.groups[name] || (data.groups[name] = []);
    for (const o of options) if (!cur.some((x) => x.label.toLowerCase() === o.label.toLowerCase())) cur.push(o);
    data.paramMap[name] ||= param;
  };
  const handleClick = async () => {
    const mark = () => page.evaluate(() => document.querySelectorAll('[data-hud-target]').forEach((n) => n.removeAttribute('data-hud-target'))).catch(() => {});
    try {
      if (st.step === 0) {
        const lazy = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
        const grid = await page.evaluate(`(${analyzeGrid})(${JSON.stringify(lazy)}, document.querySelector('[data-hud-target]'))`).catch(() => null);
        const g = grid?.detectedGrids?.[0];
        if (!g?.samples?.length) { st.msg = 'No card grid found at that click - click directly on a poster or title.'; return; }
        if (g.itemCount < 3) { st.msg = `Only ${g.itemCount} cards matched - need >= 3 siblings.`; return; }
        data.grid = grid; data.gridUrl = stripHash(page.url());
        await page.evaluate((s) => { try { document.querySelectorAll(s).forEach((e) => { e.style.outline = '3px solid #22c55e'; }); } catch { /* ignore */ } }, g.containerSelector).catch(() => {});
        st.msg = `Captured ${g.itemCount} cards (${g.samples.length} samples).`;
      } else if (st.step === 1) {
        const r = await page.evaluate(`(() => { ${taxonomyHelpers}\n return (${guidedFilter})(); })()`).catch(() => null);
        if (!r || r.error || !r.options?.length) { st.msg = r?.error || 'Nothing captured from that click.'; return; }
        data.history.push(JSON.stringify({ groups: data.groups, paramMap: data.paramMap, dropdowns: data.dropdowns, custom: data.custom }));
        mergeOptions(r.group, r.options, r.param);
        if (r.kind === 'select') data.dropdowns.push({ name: r.param, id: r.id, options: r.options });
        else data.custom.push({ name: r.group, options: r.options });
        await snapshotFilters();
        st.msg = `Captured "${r.group}": ${r.options.length} options.`;
      } else if (st.step === 2) {
        const r = await page.evaluate(guidedEpisode).catch(() => null);
        if (!r || r.error) { st.msg = r?.error || 'Nothing captured from that click.'; return; }
        data.episode = r; st.single = false;
        st.msg = `Captured ${r.grid.itemCount} episodes${r.requiresJs ? ' (JS-rendered)' : ''}.`;
      }
    } finally {
      await mark();
    }
  };
  const act = async (name) => {
    if (name === 'toggle') { st.pick = !st.pick; st.msg = ''; }
    else if (name === 'next') {
      if (st.step === 0 && !data.grid) st.msg = 'Capture a card grid first (Pick Card Mode ON, click a card).';
      else {
        if (st.step === 1) await snapshotFilters();
        st.step = Math.min(3, st.step + 1); st.pick = false; st.msg = '';
      }
    } else if (name === 'undo') {
      const prev = data.history.pop();
      if (prev) { Object.assign(data, JSON.parse(prev)); st.msg = 'Last group removed.'; } else st.msg = 'Nothing to undo.';
    } else if (name === 'single') {
      data.episode = null; st.single = true; st.step = 3; st.pick = false; st.msg = 'Single video mode.';
    } else if (name === 'finish') {
      finish();
    }
    return hudState();
  };
  gctx.cur = {
    hudState,
    act,
    click: async () => {
      if (busy) return;
      busy = true;
      try { await handleClick(); } finally { busy = false; }
    }
  };

  console.log('GUIDED MODE: follow the HUD in the Firefox window (bottom-right). Close the window to abort.');
  try {
    await Promise.race([finished, closed]);
  } finally {
    gctx.cur = null;
  }
  checkBrowserOpen(session);

  // ---- finalize: write the canonical 5 JSON files ----
  const watchPageUrl = page.url();
  await extractDomVideos(page, streams, watchPageUrl);
  const controls = await page.evaluate(analyzeControls).catch(() => ({ audioOptions: [], servers: [], qualities: [] }));
  const watchAuto = await page.evaluate(analyzeWatch, episodeSelectors).catch(() => ({ iframes: [], detectedGrids: [] }));
  const pageUrl = data.gridUrl || stripHash(baseUrl);
  const origin = new URL(pageUrl).origin;
  const grid = data.grid || { detectedGrids: [], pagination: null, cardTags: [] };
  writeJson(path.join(siteDir, '1_search_dom.json'), { pageUrl, requiresJsRender: opened.requiresJsRender, iframes: [], detectedGrids: grid.detectedGrids || [], pagination: grid.pagination ?? null });

  const f = data.filterSnap;
  const fg = Object.keys(data.groups).length ? { ...data.groups } : { ...(f?.filterGroups || {}) };
  const paramMap = Object.keys(data.paramMap).length ? { ...data.paramMap } : { ...(f?.filterParamMap || {}) };
  const addTags = (opts) => {
    if (!opts?.length) return;
    const cur = fg.Tags || (fg.Tags = []);
    for (const o of opts) if (!cur.some((x) => x.label.toLowerCase() === o.label.toLowerCase())) cur.push(o);
    paramMap.Tags ||= 'tags';
  };
  addTags((grid.cardTags || []).filter((t) => t && t.length <= 30 && isTaxonomyLabel(t))
    .map((t) => ({ label: t, value: t.toLowerCase().replace(/\s+/g, '-'), url: null })));
  addTags(await inspectTaxonomy(page, extractTaxonomyFromPage, true).catch(() => []));
  let searchUrlPattern = null;
  if (f?.searchAction && f.queryParam) {
    const u = new URL(f.searchAction);
    u.searchParams.set(f.queryParam, '{query}');
    searchUrlPattern = u.href.replace('%7Bquery%7D', '{query}');
  }
  searchUrlPattern ||= `${origin}/search?keyword={query}`;
  const allTagLabels = [...new Set(Object.values(fg).flat().map((o) => o.label))];
  writeJson(path.join(siteDir, '2_filters.json'), {
    siteOrigin: origin, searchUrlPattern,
    filterParamKeys: [...new Set(Object.values(paramMap).filter(Boolean))],
    filterFormAction: f?.filterFormAction || null, filterParamMap: paramMap,
    forms: f?.forms || [], dropdowns: data.dropdowns.length ? data.dropdowns : (f?.dropdowns || []),
    inputGroups: f?.inputGroups || [], customDataFilters: data.custom.length ? data.custom : (f?.customDataFilters || []),
    totalTagsFound: allTagLabels.length, tagsAndCategories: allTagLabels, filterGroups: fg
  });

  await Promise.race([Promise.allSettled([...pending]), sleep(1000)]);
  const ep = data.episode;
  const detectedEpisodes = ep ? [ep.grid] : (st.single ? [] : watchAuto.detectedGrids);
  const episodesCount = detectedEpisodes[0]?.itemCount || 0;
  const requiresJsEpisodes = !!(ep?.requiresJs || capture.episodeApi || apis.some((a) => episodeListApi.test(new URL(a.url).pathname)));
  const hasWatch = !!(streams.size || ep || st.single || watchAuto.iframes.length);
  const watchUrl = hasWatch ? watchPageUrl : '';
  const iframes = watchAuto.iframes.filter((i) => !isAd(i.src));
  writeJson(path.join(siteDir, '3_watch_dom.json'), {
    pageUrl: watchUrl, singleVideoMode: st.single || (!episodesCount && !requiresJsEpisodes), requiresJsEpisodes,
    iframes, detectedGrids: detectedEpisodes, pagination: null
  });

  const cookies = await context.cookies([watchUrl || pageUrl, ...streams.keys()]).catch(() => []);
  const outStreams = [];
  for (const s of [...streams.values()]) {
    checkBrowserOpen(session);
    const frameUrl = /^https?:\/\//i.test(s.frameUrl) ? s.frameUrl : watchUrl || pageUrl;
    const h = {
      ...s.headers,
      referer: s.headers.referer || frameUrl,
      origin: s.headers.origin || new URL(frameUrl).origin,
      'user-agent': s.headers['user-agent'] || UA
    };
    const streamCookies = await s.cookieHeader ?? (await context.cookies(s.url).catch(() => []))
      .map((c) => `${c.name}=${c.value}`).join('; ');
    if (streamCookies) h.cookie = streamCookies;
    const isDash = /\.mpd(?:[?#]|$)/i.test(s.url) || /dash\+xml/i.test(s.mime);
    const isMp4 = /\.mp4(?:[?#]|$)/i.test(s.url) || /video\/mp4/i.test(s.mime);
    const info = isDash ? { deliveryType: 'DASH', variants: [] } : isMp4 ? { deliveryType: 'MP4', variants: [] } :
      await fetchVariants(context, s.url, h) || { deliveryType: 'HLS_SINGLE', variants: [] };
    const type = info.deliveryType === 'DASH' ? 'mpd' : info.deliveryType === 'MP4' ? 'mp4' : 'm3u8';
    outStreams.push({ url: s.url, type, deliveryType: info.deliveryType, variants: info.variants, frameUrl,
      headers: { Referer: h.referer, Origin: h.origin, 'User-Agent': h['user-agent'], Cookie: streamCookies } });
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
  capture.stop();
  writeJson(path.join(siteDir, '5_spa_apis.json'), { capturedApis: apis });

  const cardsCount = grid.detectedGrids?.[0]?.samples?.length || 0;
  const streamsCount = outStreams.length;
  const status = cardsCount >= 1 && (streamsCount > 0 || episodesCount > 0 || iframes.length > 0 || st.single) ? 'WORKING' : 'CATALOG_ONLY';
  const idx = repo.sites.findIndex((s) => s.id === site.id);
  const mirrors = [site.baseUrl, ...(site.mirrors || [])].map((u) => u.replace(/\/$/, '')).filter((u, i, a) => u !== baseUrl && a.indexOf(u) === i);
  const entry = {
    id: site.id, name: site.name, baseUrl, mirrors, status,
    category: 'anime', language: 'en', version: 1, enabled: true, iconUrl: `${baseUrl}/favicon.ico`,
    files: {
      searchDom: `sites/${site.id}/1_search_dom.json`, filters: `sites/${site.id}/2_filters.json`,
      watchDom: `sites/${site.id}/3_watch_dom.json`, streams: `sites/${site.id}/4_streams.json`, spaApis: `sites/${site.id}/5_spa_apis.json`
    }
  };
  if (idx >= 0) repo.sites[idx] = { ...repo.sites[idx], ...entry, version: (repo.sites[idx].version || 1) + 1 };
  else repo.sites.push(entry);
  repo.updatedAt = new Date().toISOString().slice(0, 10);
  writeJson(repoPath, repo);
  session.capture = null;
  return {
    id: site.id, name: site.name, status, resolvedUrl: baseUrl, cardsCount, filterGroupsCount: Object.keys(fg).length,
    episodesCount, streamsCount, apisCount: apis.length, error: null
  };
}

AD_HOST_SET = await loadAdBlockSet();
const browser = await firefox.launch({
  headless: false,
  firefoxUserPrefs: {
    // TRR-first mode lets Firefox fall back to system DNS in the same window.
    'network.trr.mode': 2,
    'network.trr.uri': 'https://cloudflare-dns.com/dns-query',
    'network.trr.bootstrapAddress': '1.1.1.1',
    'dom.disable_open_during_load': true
  }
});
const results = [];
try {
  const session = await createSession(browser);
  if (guided) await installGuidedHud(session);
  for (const site of selectedTargets) {
    console.log(`\n=== ${guided ? 'Guided inspection' : 'Extracting'} ${site.name} ===`);
    try {
      const res = guided ? await runGuided(session, site) : await extractSite(session, site);
      results.push(res);
      console.log(`  [${res.status}] sites/${site.id}/ (cards=${res.cardsCount}, eps=${res.episodesCount}, streams=${res.streamsCount})`);
    } catch (e) {
      if (e.userClosed) throw e;
      checkBrowserOpen(session, e);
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
} catch (e) {
  if (!e.userClosed && !CLOSED_TARGET.test(String(e.message || e))) throw e;
  console.log('  Firefox window closed. Stopping extraction.');
} finally {
  await browser.close().catch(() => {});
}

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
if (!guided) writeJson(path.resolve('extraction-report.json'), report);
console.log('\n=== EXTRACTION SUMMARY ===');
console.table(results.map(({ id, name, status, cardsCount, filterGroupsCount, episodesCount, streamsCount, apisCount }) => ({
  id, name, status, cards: cardsCount, filters: filterGroupsCount, eps: episodesCount, streams: streamsCount, apis: apisCount
})));
