import type { BlockProps } from './types'

export default function Verdict({ block, refs }: BlockProps<'verdict'>) {
  const { verdict } = block
  return <div className="b54-v">
    <p>{verdict.text} {refs(verdict)}</p>
    {verdict.reason && <div>{verdict.reason}</div>}
  </div>
}
