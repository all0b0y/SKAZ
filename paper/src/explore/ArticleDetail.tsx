import type { ReactNode } from 'react'
import { Icon } from '../core'
import type { KbScienceWork } from '../types'

// Before a finding has a checked read_url, use the same source order as Explore's _read_url.
export function external(work:KbScienceWork, readUrl?:string|null) {
  const url = readUrl ?? work.locations.find(item => item.kind === 'arxiv_html')?.url
    ?? work.locations.find(item => item.kind === 'open_page' && item.open_access)?.url
    ?? (work.arxiv_id ? 'https://arxiv.org/abs/' + work.arxiv_id : undefined)
    ?? work.locations.find(item => item.kind === 'publisher')?.url
    ?? (work.doi ? 'https://doi.org/' + work.doi : work.access.publisher_url)
  if (!url) {return}
  try {
    const address = new URL(url)
    if (['https:', 'http:'].includes(address.protocol) && !address.username && !address.password) {return address}
  } catch { /* Older records can have no web address. */ }
}

export function ArticleDetail({work, id, summary, readUrl, children}:{
  work:KbScienceWork; id:string; summary?:string|null; readUrl?:string|null; children?:ReactNode
}) {
  const url = external(work,readUrl)
  return <div className="x-detail">
    <p className="x-short"><span>In short</span>{summary || work.abstract || work.title}</p>
    <p className="x-by">{[work.authors.join(', '), [work.venue,work.publication.year].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}</p>
    <div className="x-detail__acts">
      {children}
      {url && <button type="button" className="btn line sm" data-act="x-external" data-id={id}
        onClick={() => window.open(url.href, '_blank', 'noopener,noreferrer')}>{url.hostname}<Icon name="arrow-up-right"/></button>}
    </div>
  </div>
}
