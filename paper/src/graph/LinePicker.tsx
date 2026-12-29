import { useState } from 'react'
import { Icon, Popover } from '../core'
import { Switch } from '../settings/controls'
import type { Lines } from './scene'

const switches = [['connection', 'Connections'], ['text', 'Links in the text'], ['auto', 'Automatic lists']] as const

export function LinePicker({ lines, change }: { lines: Lines; change: (lines: Lines) => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  return <>
    <button type="button" className="btn sm" aria-haspopup="dialog" aria-expanded={!!anchor}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}>Lines<Icon name="chevron-down" /></button>
    {anchor && <Popover anchor={anchor} label="Lines on the graph" onClose={() => setAnchor(null)} className="g54-lines">
      <div className="pop__sec">Lines on the graph</div>
      {switches.map(([kind, label]) => <label key={kind}>{label}
        <Switch label={label} value={lines[kind]} onChange={value => change({ ...lines, [kind]: value })} />
      </label>)}
    </Popover>}
  </>
}
