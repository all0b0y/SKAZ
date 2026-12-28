import type { BlockProps } from './types'

export default function Steps({ block, refs }: BlockProps<'steps'>) {
  return <ol className="b54-st">{block.steps.map(step =>
    <li key={step.id}><div>
      <b>{step.title}</b> {refs(step)}
      {step.text && <p>{step.text}</p>}
    </div></li>
  )}</ol>
}
