import { firefox } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0';
const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'adservice.google', 'acscdn.com',
  'popads.net', 'popcash.net', 'exoclick.com', 'trafficjunky', 'propellerads',
  'mc.yandex.ru', 'yandex', 'taboola', 'outbrain'
];
const FATAL = ['Target page, context or browser has been closed', 'NS_ERROR_CONNECTION_RESET'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAd = (u) => AD_HOSTS.some((h) => u.toLowerCase().includes(h));
const writeJson = (p, d) => fs.writeFileSync(p, JSON.stringify(d, null, 2));

const targets = JSON.parse(fs.readFileSync('targets.json', 'utf8'));
const repoPath = path.resolve('repo.json');
const repo = fs.existsSync(repoPath)
  ? JSON.parse(fs.readFileSync(repoPath, 'utf8'))
  : { repoId: 'anistream-personal-repo', name: 'AniStream Personal Sites', author: 'your-github-username', version: 1, updatedAt: '', sites: [] };

async function newContext(browser) {
  const context = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 } });
  await context.addInitScript(() => { window.open = () => null; });
  await context.route('**/*', (route) => {
    if (isAd(route.request().url())) return route.abort().catch(() => {});
    return route.continue().catch(() => {});
  });
  return context;
}

async function openWithMirrorFallback(browser, site, targetPath = '') {
  const bases = [site.baseUrl, ...(site.mirrors || [])];
  for (const base of bases) {
    const clean = base.replace(/\/$/, '');
    const url = clean + targetPath;
    let context;
    try {
      context = await newContext(browser);
      const page = await context.newPage();
      context.on('page', (popup) => { if (popup !== page) popup.close().catch(() => {}); });
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      if (resp && resp.status() >= 400) throw new Error(`HTTP ${resp.status()}`);
      console.log(`  OK ${url}`);
      return { context, page, baseUrl: clean };
    } catch (e) {
      const msg = String(e.message || e).split('\n')[0];
      console.log(`  FAIL ${url} (${FATAL.some((f) => msg.includes(f)) ? 'crash/reset' : 'error'}: ${msg}) -> next mirror`);
      if (context) await context.close().catch(() => {});
    }
  }
  return null;
}

async function lazyScroll(page) {
  await page.waitForSelector('img', { timeout: 8000 }).catch(() => {});
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.scrollBy(0, 1500)).catch(() => {});
    await sleep(600);
  }
  await sleep(3500);
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
}

// ---------- in-page analyzers ----------
function discoverCatalogLinks() {
  const BAD = /\/(w2g|watch2gether|random|news|community|discord|contact|login|register|signup|dmca|terms|privacy|donate|android-app|ios-app|faq|about)(\/|$|\?)/i;
  const rules = [[/\/filter(\/|\?|$)/i, 10], [/\/browse(\/|\?|$)/i, 9], [/\/catalog(\/|\?|$)/i, 7], [/\/az-list(\/|\?|$)/i, 6],
    [/\/anime(\/|\?|$)/i, 5], [/\/series(\/|\?|$)/i, 4], [/\/movies?(\/|\?|$)/i, 4], [/\/search(\/|\?|$)/i, 3]];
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
    if (depth === 2 && !/filter|browse|catalog|az-list/.test(u.pathname)) score -= 2;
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

function analyzeGrid(lazyAttr) {
  const BAD_PATH = /\/(w2g|watch2gether|random|news|community|discord|contact|login|register|signup|dmca|terms|privacy|donate|android-app|ios-app|faq|about)(\/|$|\?)/i;
  const BAD_HOST = /(discord\.|myanimelist\.|anilist\.co|(^|\.)mal\.)/i;
  const BAD_TEXT = /^(w2g|watch2gether|random|news|community|discord|mal|anilist|contact|login|register|signup|dmca|terms|privacy|donate|android app|ios app|faq|about)$/i;
  const inChrome = (el) => !!el.closest('header, nav, footer');
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const goodLink = (a) => {
    if (!a || inChrome(a)) return false;
    const h = a.getAttribute('href') || '';
    if (!h || /^(#|javascript:|mailto:)/i.test(h)) return false;
    let u; try { u = new URL(h, location.href); } catch { return false; }
    if (BAD_PATH.test(u.pathname) || (u.origin !== location.origin && BAD_HOST.test(u.host))) return false;
    return !BAD_TEXT.test(a.textContent.trim());
  };
  const okClass = (c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28 && !/\d{3,}/.test(c) && !/^(active|show|hide|lazyload|lazyloaded|loaded|swiper-slide.*)$/.test(c);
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
  const isCardTag = (el) => el.matches('div.flw-item, article, li, div[class*="item"], div[class*="card"]');
  const linkOf = (el) => (el.tagName === 'A' ? el : [...el.querySelectorAll('a[href]')].find(goodLink));
  const strategies = [
    { id: 1, ok: (el) => hasS1(el) && goodLink(el) },
    { id: 2, ok: (el) => isCardTag(el) && hasS2img(el) && !!linkOf(el) && goodLink(linkOf(el)) },
    { id: 3, ok: (el) => hasS3(el) && !!linkOf(el) && goodLink(linkOf(el)) },
    { id: 4, ok: (el) => hasS4(el) && !!linkOf(el) && goodLink(linkOf(el)) }
  ];
  const seeds = [...document.querySelectorAll('img, [style*="background-image"], picture')].filter((e) => !inChrome(e));
  let best = null;
  for (const st of strategies) {
    const groups = new Map();
    for (const seed of seeds) {
      let el = seed;
      for (let d = 0; d < 6 && el; d++, el = el.parentElement) {
        if (!el.parentElement || inChrome(el) || el === document.body) break;
        if (!st.ok(el)) continue;
        const key = sel(el);
        const pm = groups.get(el.parentElement) || new Map();
        const set = pm.get(key) || new Set();
        set.add(el); pm.set(key, set); groups.set(el.parentElement, pm);
      }
    }
    for (const [parent, pm] of groups) {
      for (const [key, set] of pm) {
        const items = [...set].filter((e) => sel(e) === key);
        if (items.length < 6) continue;
        const score = items.length + (st.id === 2 ? 0.5 : 0) + (key.includes('flw-item') ? 1 : 0);
        if (!best || score > best.score) best = { score, items, key, parent, strat: st.id };
      }
    }
  }
  if (!best) return { detectedGrids: [], pagination: null };
  const { items, key, parent, strat } = best;
  const probe = items.slice(0, 5);
  const present = (cands) => cands.filter((c) => probe.some((it) => { try { return it.querySelector(c); } catch { return false; } }));
  let linkC = present(['h3.film-name a', '.film-name a', 'a.film-poster-ahref', 'h2 a', 'h3 a', 'h4 a', 'a.name', 'a[class*="title"]', 'a[class*="poster"]', 'a[class*="link"]'])
    .filter((c) => goodLink(probe[0].querySelector(c)) || !probe[0].querySelector(c));
  if (!linkC.length) linkC = ['a[href]'];
  let titleC = present(['h3.film-name a', '.film-name a', '.dynamic-name', '.film-name', 'h3 a', 'h2 a', 'h4 a', 'h3', 'h2', 'h4', "[class*='title']", "[class*='name']"]);
  if (!titleC.length) titleC = present(['a[title]']).length ? ['a[title]'] : ['a[href]'];
  const tagC = present(['.tick-sub', '.tick-dub', '.tick-eps', '.tick-item', '.fdi-item', "[class*='badge']", "[class*='quality']"]);
  const firstImg = probe.map((p) => p.querySelector('img')).find(Boolean);
  let imageSel; let attribute;
  if (strat === 3 && !firstImg) { imageSel = '[style*="background-image"]'; attribute = 'style'; }
  else if (strat === 4 && !firstImg) { imageSel = 'picture source'; attribute = probe[0].querySelector('picture source[srcset]') ? 'srcset' : 'data-srcset'; }
  else {
    const ic = firstImg ? [...firstImg.classList].find(okClass) : null;
    imageSel = ic ? `img.${ic}, img` : 'img';
    attribute = lazyAttr && lazyAttr !== 'src' ? lazyAttr : 'src';
  }
  const imgUrl = (it) => {
    const im = it.querySelector('img');
    let u = im?.getAttribute('data-src') || im?.getAttribute('data-lazy-src') || im?.getAttribute('src') || '';
    if (!u || u.startsWith('data:')) {
      const so = it.querySelector('picture source');
      u = (so?.getAttribute('srcset') || so?.getAttribute('data-srcset') || '').split(',')[0].trim().split(' ')[0] || u;
    }
    if (!u || u.startsWith('data:')) u = bgOf(it) || bgOf(it.querySelector('[style*="background-image"]') || it) || '';
    return abs(u.startsWith('data:') ? '' : u);
  };
  const seen = new Set(); const samples = [];
  for (const it of items) {
    let te = null;
    for (const c of titleC) { te = it.querySelector(c); if (te && (te.textContent.trim() || te.getAttribute('title'))) break; }
    const title = (te?.getAttribute('title') || te?.getAttribute('data-jname') || te?.textContent || it.querySelector('img')?.getAttribute('alt') || '').trim().replace(/\s+/g, ' ');
    let a = null;
    for (const c of linkC) { a = it.querySelector(c); if (a) break; }
    a = a || linkOf(it);
    const href = abs(a?.getAttribute('href') || (te && te.closest('a')?.getAttribute('href')));
    const visibleTags = tagC.length ? [...it.querySelectorAll(tagC.join(', '))].map((n) => n.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean) : [];
    if (!title || !href || seen.has(href)) continue;
    seen.add(href);
    samples.push({ title, href, thumbnail: imgUrl(it), visibleTags });
    if (samples.length >= 15) break;
  }
  const containerSelector = /\./.test(key) ? key : `${sel(parent)} > ${key}`;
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
    pagination: nx ? abs(nx.getAttribute('href')) : null
  };
}

function analyzeFilters() {
  const SKIP = new Set(['sm', 'sd', 'em', 'ed']);
  const PLACE = new Set(['year', 'month', 'day', 'default', 'all', 'any']);
  const keyMap = [[/genre/i, 'Genres'], [/^type$/i, 'Type'], [/status/i, 'Status'], [/rat/i, 'Rating'], [/score/i, 'Score'], [/season/i, 'Season'], [/lang/i, 'Language'], [/sort/i, 'Sort']];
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
  // D: category navigation links
  if (!groups.Genres) {
    const seen = new Set(); const opts = [];
    document.querySelectorAll('a[href*="/genre/"], a[href*="/category/"], a[href*="/tag/"]').forEach((a) => {
      const label = txt(a);
      const value = a.getAttribute('href').split('?')[0].split('/').filter(Boolean).pop();
      if (!label || label.length > 40 || !value || seen.has(value)) return;
      seen.add(value); opts.push({ label, value });
    });
    if (opts.length) { put('Genres', clean(opts), 'genres'); customDataFilters.push({ name: 'Genres', options: clean(opts) }); }
  }
  const forms = [...document.querySelectorAll('form')].map((f) => ({
    action: new URL(f.getAttribute('action') || '', location.href).href,
    method: (f.method || 'get').toLowerCase(),
    inputs: [...f.querySelectorAll('input[name], select[name]')].map((i) => ({ name: i.name, type: i.type || i.tagName.toLowerCase() }))
  }));
  const sf = forms.find((f) => f.inputs.some((i) => /^(keyword|q|query|s|search)$/i.test(i.name)));
  const qp = sf?.inputs.find((i) => /^(keyword|q|query|s|search)$/i.test(i.name))?.name;
  const tags = [...new Set(Object.values(groups).flat().map((o) => o.label))];
  return {
    forms, dropdowns, inputGroups, customDataFilters, filterGroups: groups, filterParamKeys: [...new Set(Object.values(paramNames))],
    tagsAndCategories: tags, totalTagsFound: tags.length,
    searchAction: sf ? sf.action.split('?')[0] : null, queryParam: qp || null
  };
}

function pageState() {
  const hasEps = !!document.querySelector('div.ss-list a.ssl-item, .ss-list a.ep-item, a[data-number], a[href*="?ep="], button[id*="base-ui"]');
  const hasPlayer = !!document.querySelector('iframe#iframe-embed, #player iframe, video');
  const cta = document.querySelector('a[href*="/watch/"], a.btn-play, a[href*="ep="]') ||
    [...document.querySelectorAll('a[href]')].find((a) => /^\s*watch( now)?\s*$/i.test(a.textContent));
  return { isWatch: /\/watch\//i.test(location.pathname) || /[?&]ep=\d+/i.test(location.search), hasEps, hasPlayer, cta: cta ? new URL(cta.getAttribute('href'), location.href).href : null };
}

function analyzeWatch() {
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const okClass = (c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28 && !/\d{3,}/.test(c);
  const sel = (el) => el.tagName.toLowerCase() + (([...el.classList].find(okClass)) ? '.' + [...el.classList].find(okClass) : '');
  const cands = ['div.ss-list > a.ssl-item', '.ss-list a.ep-item', 'a[data-number]', 'a[href*="?ep="]', "button[id*='base-ui']"];
  let epSel = null; let els = [];
  for (const c of cands) { els = [...document.querySelectorAll(c)].filter((e) => !e.closest('header, nav, footer')); if (els.length) { epSel = c; break; } }
  const grids = [];
  if (epSel) {
    const first = els[0];
    const cont = `${sel(first.parentElement)} > ${sel(first)}`;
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
      containerSelector: epSel.includes('>') ? epSel : cont, itemCount: els.length,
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
  const iframes = [...document.querySelectorAll('iframe')].map((f) => ({ id: f.id || '', src: f.src || f.getAttribute('data-src') || '' })).filter((f) => f.src && !BADF.test(f.src));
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

async function fetchVariants(url, h) {
  try {
    const res = await fetch(url, { headers: { Referer: h.referer || '', Origin: h.origin || '', 'User-Agent': h['user-agent'] || UA } });
    const lines = (await res.text()).split(/\r?\n/);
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
    return { deliveryType: 'HLS_SINGLE', variants: [] };
  }
}

async function discoverCatalogUrl(page, baseUrl) {
  const links = await page.evaluate(discoverCatalogLinks).catch(() => []);
  if (!links.length) return baseUrl;
  console.log(`  catalog candidates: ${links.slice(0, 3).map((l) => `${l.href} (${l.score})`).join(', ')}`);
  return links[0].href;
}

async function extractSite(browser, site) {
  const siteDir = path.resolve('sites', site.id);
  fs.mkdirSync(siteDir, { recursive: true });
  const opened = await openWithMirrorFallback(browser, site, site.searchPath || '');
  if (!opened) throw new Error('all mirrors failed');
  const { context, page, baseUrl } = opened;
  const streams = []; const apis = [];
  const SPA_RE = /\/ajax\/|\/api\/|\/v\d+\//i;
  try {
    context.on('request', (req) => {
      const u = req.url();
      if (isAd(u) || /\.(ts|m4s)(\?|$)/i.test(u)) return;
      if (/\.(m3u8|mpd|mp4)(\?|$)/i.test(u) && !streams.some((s) => s.url === u)) {
        streams.push({ url: u, headers: req.headers(), frameUrl: req.frame()?.url() || '' });
      }
    });
    context.on('response', async (res) => {
      try {
        const req = res.request(); const u = res.url();
        if (isAd(u) || !['fetch', 'xhr'].includes(req.resourceType())) return;
        if (!(res.headers()['content-type'] || '').includes('json') && !SPA_RE.test(u)) return;
        const body = await res.json();
        if (apis.length >= 60 || apis.some((a) => a.url === u && a.method === req.method())) return;
        apis.push({
          method: req.method(), url: u, requestBody: req.postData() || null,
          topLevelKeys: body && typeof body === 'object' ? Object.keys(body).slice(0, 30) : [],
          samplePreview: JSON.stringify(body).slice(0, 600)
        });
      } catch { /* ignore */ }
    });

    // catalog discovery
    let landing = baseUrl;
    if (!site.searchPath) {
      await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
      const target = await discoverCatalogUrl(page, baseUrl);
      if (target !== page.url()) {
        try { await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 25000 }); landing = target; }
        catch (e) { console.log(`  catalog nav failed: ${String(e.message).split('\n')[0]}`); }
      }
    }
    const lazyAttr = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
    await lazyScroll(page);
    let grid = await page.evaluate(analyzeGrid, lazyAttr).catch(() => ({ detectedGrids: [], pagination: null }));
    if (!grid.detectedGrids?.length && page.url().replace(/\/$/, '') !== baseUrl) {
      console.log('  no grid on catalog page, falling back to baseUrl');
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      const lazyAttr2 = await page.evaluate(detectLazyImgAttr).catch(() => 'src');
      await lazyScroll(page);
      grid = await page.evaluate(analyzeGrid, lazyAttr2).catch(() => grid);
    }
    const pageUrl = page.url();
    writeJson(path.join(siteDir, '1_search_dom.json'), { pageUrl, iframes: [], detectedGrids: grid.detectedGrids || [], pagination: grid.pagination ?? null });

    // 2 filters
    const f = await page.evaluate(analyzeFilters).catch(() => null);
    const origin = new URL(pageUrl).origin;
    writeJson(path.join(siteDir, '2_filters.json'), {
      siteOrigin: origin,
      searchUrlPattern: f?.searchAction && f.queryParam ? `${f.searchAction}?${f.queryParam}={query}` : `${origin}/search?keyword={query}`,
      filterParamKeys: Array.isArray(f?.filterParamKeys) ? f.filterParamKeys : [], forms: f?.forms || [], dropdowns: f?.dropdowns || [],
      inputGroups: f?.inputGroups || [], customDataFilters: f?.customDataFilters || [],
      totalTagsFound: f?.totalTagsFound || 0, tagsAndCategories: f?.tagsAndCategories || [],
      filterGroups: f?.filterGroups || {}
    });

    // 3 + 4 watch
    let watchUrl = site.sampleWatchUrl || '';
    const firstHref = grid.detectedGrids?.[0]?.samples?.[0]?.href;
    if (!watchUrl && firstHref) watchUrl = new URL(firstHref, baseUrl).href;
    let watch = { iframes: [], detectedGrids: [] };
    let controls = { audioOptions: [], servers: [], qualities: [] };
    if (watchUrl) {
      try {
        await page.goto(watchUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await sleep(2500);
        const st = await page.evaluate(pageState).catch(() => ({}));
        if (!st.isWatch && st.cta && st.cta !== page.url()) {
          console.log(`  two-hop -> ${st.cta}`);
          await page.goto(st.cta, { waitUntil: 'domcontentloaded', timeout: 25000 });
        }
        await page.waitForSelector("div.ss-list a.ssl-item, .ss-list a.ep-item, a[data-number], a[href*='?ep='], button[id*='base-ui']", { timeout: 6000 }).catch(() => {});
        await sleep(2000);
        watchUrl = page.url();
        watch = await page.evaluate(analyzeWatch).catch(() => watch);
        controls = await page.evaluate(analyzeControls).catch(() => controls);
        const waitStream = async (ms) => { const t = Date.now(); while (Date.now() - t < ms && !streams.length) await sleep(250); };
        await waitStream(4000);
        if (!streams.length) {
          for (const s of ['.servers-sub .server-item', '[data-server-id]', '.play-btn', 'button[class*="play"]']) {
            await page.locator(s).first().click({ timeout: 2000 }).catch(() => {});
            for (const fr of page.frames()) await fr.locator('button[class*="play"], .play-btn, video').first().click({ timeout: 1000 }).catch(() => {});
            await waitStream(2500);
            if (streams.length) break;
          }
          await waitStream(6000);
        }
      } catch (e) {
        console.log(`  watch step failed: ${String(e.message).split('\n')[0]}`);
      }
    }
    writeJson(path.join(siteDir, '3_watch_dom.json'), { pageUrl: watchUrl, iframes: watch.iframes, detectedGrids: watch.detectedGrids, pagination: null });

    const cookies = await context.cookies().catch(() => []);
    const outStreams = [];
    for (const s of streams) {
      const h = s.headers;
      const type = /\.m3u8/i.test(s.url) ? 'm3u8' : /\.mpd/i.test(s.url) ? 'mpd' : 'mp4';
      let info = { deliveryType: type === 'm3u8' ? 'HLS_SINGLE' : type === 'mpd' ? 'DASH' : 'MP4', variants: [] };
      if (type === 'm3u8') info = await fetchVariants(s.url, h);
      outStreams.push({ url: s.url, type, deliveryType: info.deliveryType, variants: info.variants, frameUrl: s.frameUrl, headers: { Referer: h.referer || '', Origin: h.origin || '', 'User-Agent': h['user-agent'] || UA } });
    }
    const m = outStreams[0];
    const rawH = streams[0]?.headers || {};
    const authNames = ['authorization', 'x-auth-token', 'x-api-key'].filter((k) => rawH[k]).map((k) => k.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join('-'));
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

    writeJson(path.join(siteDir, '5_spa_apis.json'), { capturedApis: apis });
  } finally {
    await context.close().catch(() => {});
  }

  const mirrors = [site.baseUrl, ...(site.mirrors || [])].map((u) => u.replace(/\/$/, '')).filter((u, i, a) => u !== baseUrl && a.indexOf(u) === i);
  const entry = {
    id: site.id, name: site.name, baseUrl, mirrors,
    category: 'anime', language: 'en', version: 1, enabled: true, iconUrl: `${baseUrl}/favicon.ico`,
    files: {
      searchDom: `sites/${site.id}/1_search_dom.json`, filters: `sites/${site.id}/2_filters.json`,
      watchDom: `sites/${site.id}/3_watch_dom.json`, streams: `sites/${site.id}/4_streams.json`, spaApis: `sites/${site.id}/5_spa_apis.json`
    }
  };
  const idx = repo.sites.findIndex((s) => s.id === site.id);
  if (idx >= 0) repo.sites[idx] = { ...repo.sites[idx], ...entry, version: (repo.sites[idx].version || 1) + 1 }; else repo.sites.push(entry);
  repo.updatedAt = new Date().toISOString().slice(0, 10);
  writeJson(repoPath, repo);
}

const browser = await firefox.launch({ headless: false });
for (const site of targets) {
  console.log(`\n=== Extracting ${site.name} ===`);
  try {
    await extractSite(browser, site);
    console.log(`  done: sites/${site.id}/`);
  } catch (e) {
    console.log(`  FAILED ${site.name}: ${String(e.message || e).split('\n')[0]} - continuing`);
  }
}
await browser.close().catch(() => {});
