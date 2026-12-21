import { Icon } from '../core'

const keyIcons = {'Arrow up':'arrow-up', 'Arrow down':'arrow-down', Enter:'corner-down-left'}

export function KeyHint({label, decorative = false}: {label:keyof typeof keyIcons, decorative?:boolean}) {
  return <kbd className="cmp-key" role="img" aria-label={decorative ? undefined : label} aria-hidden={decorative || undefined}>
    <Icon name={keyIcons[label]} size={12}/>
  </kbd>
}
