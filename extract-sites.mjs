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

// ---------- in-page analyzers (serialized into the browser) ----------
function analyzeGrid() {
  const okClass = (c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28 && !/\d{3,}/.test(c) && !/^(active|show|hide|lazyload|lazyloaded|loaded)$/.test(c);
  const sel = (el) => {
    let s = el.tagName.toLowerCase();
    const c = [...el.classList].find(okClass);
    return c ? `${s}.${c}` : s;
  };
  const isCardTag = (el) => el.matches('div.flw-item, article, li, div[class*="item"], div[class*="card"]');
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const imgUrl = (im) => abs(im?.getAttribute('data-src') || im?.getAttribute('data-lazy-src') || im?.getAttribute('src'));
  let best = null;
  const parents = new Set();
  document.querySelectorAll('img').forEach((img) => {
    let el = img;
    for (let d = 0; d < 6 && el.parentElement; d++) {
      el = el.parentElement;
      if (isCardTag(el) && el.querySelector('a[href]') && el.parentElement) parents.add(el.parentElement);
    }
  });
  for (const parent of parents) {
    const groups = {};
    for (const ch of parent.children) {
      if (!isCardTag(ch) || !ch.querySelector('a[href]') || !ch.querySelector('img')) continue;
      (groups[sel(ch)] ||= []).push(ch);
    }
    for (const [k, items] of Object.entries(groups)) {
      if (items.length >= 6 && (!best || items.length > best.items.length || (items.length === best.items.length && k.includes('flw-item')))) best = { items, key: k };
    }
  }
  if (!best) return { detectedGrids: [] };
  const { items, key } = best;
  const first = items[0];
  const pick = (cands, root) => { const m = cands.filter((c) => root.querySelector(c)); return m; };
  const linkC = pick(['h3.film-name a', '.film-name a', 'a.film-poster-ahref', 'a.name', 'h3 a', 'h2 a'], first).concat('a[href]');
  const titleC = pick(['h3.film-name a', '.film-name a', '.dynamic-name', 'h3', 'h2', "[class*='title']"], first).concat('a[href]');
  const imgC = first.querySelector('img.film-poster-img') ? 'img.film-poster-img, img' : 'img';
  const tagC = pick(['.tick-sub', '.tick-dub', '.tick-eps', '.fdi-item', '.tick-item', "[class*='badge']"], first);
  const hasDataSrc = !!first.querySelector('img[data-src]') || !!first.querySelector('img[data-lazy-src]');
  const attribute = first.querySelector('img[data-src]') ? 'data-src' : (first.querySelector('img[data-lazy-src]') ? 'data-lazy-src' : 'src');
  const titleSel = titleC.join(', ');
  const linkSel = linkC.join(', ');
  const tagSel = tagC.length ? tagC.join(', ') : null;
  const seen = new Set();
  const samples = [];
  for (const it of items) {
    const te = it.querySelector(titleC[0]);
    const title = (te?.getAttribute('title') || te?.getAttribute('data-jname') || te?.textContent || '').trim().replace(/\s+/g, ' ');
    const a = it.querySelector(linkC[0]);
    const href = abs(a?.getAttribute('href'));
    const thumbnail = imgUrl(it.querySelector('img'));
    const visibleTags = tagSel ? [...it.querySelectorAll(tagSel)].map((n) => n.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean) : [];
    if (!title || !href || seen.has(href)) continue;
    seen.add(href);
    samples.push({ title, href, thumbnail, visibleTags });
    if (samples.length >= 15) break;
  }
  const nx = document.querySelector('a[rel="next"], .page-item.active + .page-item a, a.page-link[title="Next"], a[title="Next"]');
  return {
    detectedGrids: [{
      containerSelector: key,
      itemCount: items.length,
      linkSelector: linkSel,
      titleSelector: titleSel,
      image: { selector: imgC, attribute, sampleUrl: samples[0]?.thumbnail || '' },
      visibleTagsSelector: tagSel,
      samples
    }],
    pagination: nx ? abs(nx.getAttribute('href')) : null
  };
}

function analyzeFilters() {
  const SKIP_NAMES = new Set(['sm', 'sd', 'em', 'ed']);
  const PLACE = new Set(['year', 'month', 'day', 'default']);
  const GENRE_HINT = /^(action|adventure|comedy|drama|fantasy|romance|horror|sci-fi|slice of life)$/i;
  const keyMap = [[/genre/i, 'Genres'], [/^type$/i, 'Type'], [/status/i, 'Status'], [/rat/i, 'Rating'], [/score/i, 'Score'], [/season/i, 'Season'], [/lang/i, 'Language'], [/sort/i, 'Sort']];
  const norm = (n) => { for (const [re, k] of keyMap) if (re.test(n)) return k; return n; };
  const clean = (arr) => arr.filter((o) => o.value !== '' && o.label && !PLACE.has(o.label.trim().toLowerCase()) && !/^(all|any)$/i.test(o.label.trim()));
  const dropdowns = [];
  document.querySelectorAll('select').forEach((s, i) => {
    const name = s.name || s.id || `select_${i}`;
    if (SKIP_NAMES.has(name)) return;
    const options = clean([...s.options].map((o) => ({ label: o.textContent.trim(), value: o.value })));
    if (options.length) dropdowns.push({ name, id: s.id || '', options });
  });
  const inputMap = {};
  document.querySelectorAll('input[type=checkbox], input[type=radio]').forEach((inp, i) => {
    const name = inp.name || `input_${i}`;
    const lbl = (inp.id && document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)) || inp.closest('label') || inp.parentElement;
    (inputMap[name] ||= { name, type: inp.type, options: [] }).options.push({ label: (lbl?.textContent || inp.value).trim(), value: inp.value });
  });
  const inputGroups = Object.values(inputMap).map((g) => ({ ...g, options: clean(g.options) })).filter((g) => g.options.length);
  const chipMap = {};
  document.querySelectorAll('[data-genre], [data-tag], [data-value], .f-genre-item, .ni-list a, [role="option"]').forEach((el) => {
    const attr = ['data-genre', 'data-tag', 'data-value', 'data-id'].find((a) => el.hasAttribute(a));
    const label = el.textContent.trim().replace(/\s+/g, ' ');
    const value = (attr && el.getAttribute(attr)) || el.getAttribute('href') || label;
    const grp = el.closest('[class*="genre"], [class*="filter"], ul, [role="listbox"]');
    const name = el.matches('.f-genre-item') ? 'Genres' : (attr && attr !== 'data-id' ? attr.replace('data-', '') : (grp?.id || [...(grp?.classList || [])][0] || 'btn'));
    (chipMap[name] ||= []).push({ label, value });
  });
  const customDataFilters = Object.entries(chipMap).map(([name, options]) => ({ name, options: clean(options) })).filter((g) => g.options.length);
  const forms = [...document.querySelectorAll('form')].map((f) => ({
    action: new URL(f.getAttribute('action') || '', location.href).href,
    method: (f.method || 'get').toLowerCase(),
    inputs: [...f.querySelectorAll('input[name], select[name]')].map((i) => ({ name: i.name, type: i.type || i.tagName.toLowerCase() }))
  }));
  const filterGroups = {};
  const put = (name, opts) => {
    let k = norm(name);
    if (k === 'btn' && opts.some((o) => GENRE_HINT.test(o.label))) k = 'Genres';
    if (SKIP_NAMES.has(k)) return;
    filterGroups[k] = (filterGroups[k] || []).concat(opts.filter((o) => !(filterGroups[k] || []).some((x) => x.label === o.label)));
  };
  dropdowns.forEach((d) => put(d.name, d.options));
  inputGroups.forEach((g) => put(g.name, g.options));
  customDataFilters.forEach((g) => put(g.name, g.options));
  const tagsAndCategories = [...new Set(Object.values(filterGroups).flat().map((o) => o.label))];
  const searchForm = forms.find((f) => f.inputs.some((i) => /^(keyword|q|query|s|search)$/i.test(i.name)));
  const qp = searchForm?.inputs.find((i) => /^(keyword|q|query|s|search)$/i.test(i.name))?.name;
  return {
    forms, dropdowns, inputGroups, customDataFilters, filterGroups,
    tagsAndCategories, totalTagsFound: tagsAndCategories.length,
    searchAction: searchForm ? searchForm.action.split('?')[0] : null, queryParam: qp || null,
    filterParamKeys: [...new Set([...dropdowns.map((d) => d.name), ...inputGroups.map((g) => g.name)])]
  };
}

function pageState() {
  const cta = document.querySelector('a[href*="/watch/"], a.btn-play') ||
    [...document.querySelectorAll('a[href]')].find((a) => /^\s*watch( now)?\s*$/i.test(a.textContent));
  return { isWatch: location.pathname.includes('/watch/'), cta: cta ? new URL(cta.getAttribute('href'), location.href).href : null };
}

function analyzeWatch() {
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return u || ''; } };
  const cands = ['.ss-list a.ep-item', 'a[data-number]', 'a[href*="?ep="]', 'a[href*="/watch/"]'];
  let epSel = null; let els = [];
  for (const c of cands) { els = [...document.querySelectorAll(c)]; if (els.length) { epSel = c; break; } }
  const grids = [];
  if (epSel) {
    const first = els[0];
    const p = first.parentElement;
    const pc = [...p.classList].find((c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28);
    const fc = [...first.classList].find((c) => /^[a-zA-Z][\w-]*$/.test(c) && c.length <= 28);
    const cont = `${p.tagName.toLowerCase()}${pc ? '.' + pc : ''} > ${first.tagName.toLowerCase()}${fc ? '.' + fc : ''}`;
    const own = `${first.tagName.toLowerCase()}${fc ? '.' + fc : ''}`;
    const seen = new Set(); const samples = [];
    for (const e of els) {
      const href = abs(e.getAttribute('href'));
      const title = (e.getAttribute('title') || e.querySelector('.ep-name, .e-dynamic-name')?.textContent || e.textContent).trim().replace(/\s+/g, ' ');
      if (!href || seen.has(href)) continue;
      seen.add(href);
      samples.push({ title, href, thumbnail: null, visibleTags: [] });
      if (samples.length >= 15) break;
    }
    grids.push({
      containerSelector: cont, matchedEpisodeSelector: epSel, itemCount: els.length,
      jsoupSelectors: { container: cont, link: own, title: '.ep-name, .e-dynamic-name, [title]', number: '[data-number]' },
      linkSelector: "a.ep-item, a[href*='?ep=']", titleSelector: '.ep-name, .e-dynamic-name, [title], a',
      image: { selector: null, attribute: null, sampleUrl: null },
      visibleTagsSelector: null, samples
    });
  }
  const BADF = /nappyonsetstiffness|doubleclick|googlesyndication|acscdn|popads/i;
  const iframes = [...document.querySelectorAll('iframe')].map((f) => ({ id: f.id || '', src: f.src || f.getAttribute('data-src') || '' })).filter((f) => f.src && !BADF.test(f.src));
  return { iframes, detectedGrids: grids };
}

function analyzeControls() {
  const txt = (e) => e.textContent.trim().replace(/\s+/g, ' ');
  const audio = [];
  document.querySelectorAll('.servers-sub, .servers-dub, .servers-raw').forEach((e) => {
    const n = e.className.includes('dub') ? 'Dub' : (e.className.includes('raw') ? 'Raw' : 'Sub');
    if (!audio.includes(n)) audio.push(n);
  });
  document.querySelectorAll('button, a, div').forEach((e) => {
    const t = txt(e);
    if (/^(sub|dub|soft ?sub|hard ?sub|raw)$/i.test(t) && !audio.some((a) => a.toLowerCase() === t.toLowerCase())) audio.push(t);
  });
  const servers = [];
  document.querySelectorAll('.server-item, [data-server-id]').forEach((e) => {
    const name = txt(e).slice(0, 40);
    const group = e.closest('.servers-sub') ? 'Sub' : e.closest('.servers-dub') ? 'Dub' : '';
    if (name && !servers.some((s) => s.name === name && s.audio === group)) servers.push({ name, id: e.getAttribute('data-server-id') || e.getAttribute('data-id') || '', audio: group });
  });
  const qualities = [];
  document.querySelectorAll('button, a, li, div').forEach((e) => {
    const t = txt(e);
    if (/^(360|480|720|1080|2160)p$/i.test(t) && !qualities.includes(t)) qualities.push(t);
  });
  return { audioOptions: audio, servers, qualities };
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
  } catch (e) {
    return { deliveryType: 'HLS_SINGLE', variants: [], error: String(e.message || e).split('\n')[0] };
  }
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
    page.on('request', () => {});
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

    await lazyScroll(page);
    const pageUrl = page.url();

    // 1 search dom
    const grid = await page.evaluate(analyzeGrid).catch(() => ({ detectedGrids: [] }));
    writeJson(path.join(siteDir, '1_search_dom.json'), { pageUrl, iframes: [], detectedGrids: grid.detectedGrids || [], pagination: grid.pagination ?? null });

    // 2 filters
    const f = await page.evaluate(analyzeFilters).catch(() => null);
    const origin = new URL(pageUrl).origin;
    writeJson(path.join(siteDir, '2_filters.json'), {
      siteOrigin: origin,
      searchUrlPattern: f?.searchAction && f.queryParam ? `${f.searchAction}?${f.queryParam}={query}` : `${origin}/search?keyword={query}`,
      filterParamKeys: f?.filterParamKeys || [], forms: f?.forms || [], dropdowns: f?.dropdowns || [],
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
        let st = await page.evaluate(pageState).catch(() => ({}));
        if (!st.isWatch && st.cta) {
          console.log(`  two-hop -> ${st.cta}`);
          await page.goto(st.cta, { waitUntil: 'domcontentloaded', timeout: 25000 });
        }
        await page.waitForSelector("div.ss-list a.ep-item, a[data-number], a[href*='?ep='], button[id*='base-ui']", { timeout: 6000 }).catch(() => {});
        await sleep(1500);
        watchUrl = page.url();
        watch = await page.evaluate(analyzeWatch).catch(() => watch);
        controls = await page.evaluate(analyzeControls).catch(() => controls);
        const waitStream = async (ms) => { const t = Date.now(); while (Date.now() - t < ms && !streams.length) await sleep(250); };
        await waitStream(4000);
        if (!streams.length) {
          for (const s of ['.servers-sub .server-item', '[data-server-id]', 'button[class*="play"]']) {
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
      outStreams.push({ url: s.url, type, deliveryType: info.deliveryType, variants: info.variants, frameUrl: s.frameUrl, headers: { referer: h.referer || '', origin: h.origin || '', userAgent: h['user-agent'] || UA } });
    }
    const m = outStreams[0];
    const variantQ = [...new Set(outStreams.flatMap((s) => s.variants).map((v) => v.resolution.split('x')[1]).filter(Boolean).map((q) => q + 'p'))];
    writeJson(path.join(siteDir, '4_streams.json'), {
      pageUrl: watchUrl,
      origin: m?.headers.origin || new URL(watchUrl || pageUrl).origin,
      referer: m?.headers.referer || watchUrl,
      userAgent: UA,
      cookies: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
      streams: outStreams,
      playerControls: { audioOptions: controls.audioOptions, servers: controls.servers, qualities: controls.qualities.length ? controls.qualities : variantQ },
      streamRequirements: {
        supportsMultipleStreams: outStreams.length > 1 || outStreams.some((s) => s.variants.length > 1),
        requiresCookies: cookies.length > 0,
        cookieNames: cookies.map((c) => c.name),
        requiresReferer: !!m?.headers.referer,
        referer: m?.headers.referer || '',
        origin: m?.headers.origin || '',
        requiresAuthHeader: !!(m?.headers.authorization),
        authHeaders: m?.headers.authorization ? { Authorization: m.headers.authorization } : {},
        hasExpiringUrlTokens: outStreams.some((s) => /[?&](token|expires|exp|sig|signature|hash)=/i.test(s.url)),
        storageAuthKeys: []
      }
    });

    // 5 apis
    writeJson(path.join(siteDir, '5_spa_apis.json'), { capturedApis: apis });
  } finally {
    await context.close().catch(() => {});
  }

  const mirrors = [site.baseUrl, ...(site.mirrors || [])].map((u) => u.replace(/\/$/, '')).filter((u) => u !== baseUrl);
  const entry = {
    id: site.id, name: site.name, baseUrl, mirrors,
    category: 'anime', language: 'en', version: 1, enabled: true, iconUrl: `${baseUrl}/favicon.ico`,
    files: {
      searchDom: `sites/${site.id}/1_search_dom.json`, filters: `sites/${site.id}/2_filters.json`,
      watchDom: `sites/${site.id}/3_watch_dom.json`, streams: `sites/${site.id}/4_streams.json`, spaApis: `sites/${site.id}/5_spa_apis.json`
    }
  };
  const idx = repo.sites.findIndex((s) => s.id === site.id);
  if (idx >= 0) repo.sites[idx] = { ...repo.sites[idx], ...entry }; else repo.sites.push(entry);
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
