/* A fixed, read-only DOM projection. Both benchmark engines execute this same expression.
   No model arguments, cookies, forms, storage, scripts or page markup cross this boundary. */
((clean, normalize) => {
  const host = location.hostname
  const path = location.pathname
  const mdnSearch = host === 'developer.mozilla.org' && path.includes('/search')
  const results = mdnSearch && document.querySelector('mdn-site-search')?.shadowRoot
  const rules = [
    [host === 'docs.python.org' && path.endsWith('/search.html'), '#search-results li a', true],
    [host.endsWith('.wikipedia.org') && path === '/w/index.php', '.mw-search-result-heading a', false],
    [host === 'arxiv.org' && path.startsWith('/search'), '.arxiv-result .list-title a', false],
    [host === 'pubmed.ncbi.nlm.nih.gov' && path === '/', 'a.docsum-title', false],
    [host === 'docs.djangoproject.com' && path.endsWith('/search/'), '#content-main dt a, .search-results a, #search-results a, #content-main h2 a', true],
    [mdnSearch, results ? 'h2 a[href], h3 a[href]' : 'main h2 a, main h3 a, .search-result a, main .search-results a', true],
    [host === 'duckduckgo.com', 'a[data-testid="result-title-a"], a.result__a, article h2 a', true],
  ]
  const rule = rules.find(r => r[0])
  const hidden = 'script, style, noscript, template, [hidden], [aria-hidden="true"]'
  const articles = document.querySelectorAll('article')
  let root = document.body
  let body = ''
  for (const candidate of [
    document.querySelector('main'),
    articles.length === 1 && articles[0],
    document.querySelector('[role="main"], .body, #content-main, #mw-content-text'),
    document.body,
  ]) {
    if (!candidate || candidate.closest(hidden)) { continue }
    let text = candidate.innerText
    // An empty innerText is meaningful. Only fall back for DOMs without layout.
    if (typeof text !== 'string') {
      const copy = candidate.cloneNode(true)
      for (const node of copy.querySelectorAll(hidden)) { node.remove() }
      text = copy.textContent
    }
    if (!text?.trim()) { continue }
    root = candidate
    body = text
    break
  }
  const links = []
  const seen = new Set()
  const titleSearch = host === 'arxiv.org' && rule && new URL(location.href).searchParams.get('searchtype') === 'title'
  const wanted = titleSearch ? normalize(new URL(location.href).searchParams.get('query')) : ''
  const anchors = rule ? (results || document).querySelectorAll(rule[1]) : root?.querySelectorAll('a[href]')
  for (const a of Array.from(anchors || []).slice(0, 500)) {
    const label = clean(a.innerText || a.textContent)
    if (!label || a.closest('nav, header, footer, [hidden], [aria-hidden="true"]')) { continue }
    if (host === 'arxiv.org' && rule && !a.getAttribute('href')?.includes('/abs/')) { continue }
    if (host === 'docs.python.org' && a.getAttribute('href')?.startsWith('#')) { continue }
    try {
      const url = new URL(a.getAttribute('href'), location.href)
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 1024) { continue }
      if (url.href === location.href || seen.has(url.href)) { continue }
      seen.add(url.href)
      const arxiv = host === 'arxiv.org' && rule && a.closest('.arxiv-result')?.querySelector('.title')
      const link = {title: clean(arxiv?.textContent) || label, url: url.href}
      // A paper's exact title can be far down a page ordered by submission date.
      if (wanted && normalize(link.title) === wanted) { links.unshift(link) }
      else if (links.length < 24) { links.push(link) }
      if (!wanted && links.length === 24) { break }
    } catch { /* Ignore malformed links. */ }
  }
  // DuckDuckGo's human check replaces the results. SKAZ never answers it, so there is nothing to wait for.
  const check = host === 'duckduckgo.com' && !links.length && Boolean(document.querySelector('[class*="anomaly-modal"]'))
  const meta = key => clean(document.querySelector('head meta[property="' + key + '"],head meta[name="' + key + '"]')?.getAttribute('content'))
  return {
    url: location.href, title: clean(document.title || document.querySelector('h1')?.textContent),
    links: links.slice(0, 24), text: body.slice(0, 120 * 1024).replace(/[\uD800-\uDBFF]$/u, ''), truncated: body.length > 120 * 1024,
    published_at: meta('article:published_time') || meta('citation_publication_date'),
    modified_at: meta('article:modified_time'),
    check, pending: Boolean(rule && rule[2] && !links.length && !check && !/no results found|did not match any|no matching documents/i.test(body))
  }
})(
  value => (value || '').replaceAll(/\s+/g, ' ').trim().slice(0, 190).replace(/[\uD800-\uDBFF]$/u, ''),
  text => (text || '').toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim(),
)
