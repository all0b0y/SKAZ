/** Slots are defined by the supplied static frame. Fail early on a broken integration. */
export function slot(selector:string,parent:ParentNode=document) {
  const element=parent.querySelector<HTMLElement>(selector);
  if(!element){throw new Error('Missing Paper element '+selector);}
  return element;
}

export function isElement(target: EventTarget | null): target is Element {
  return !!target && 'nodeType' in target && target.nodeType===Node.ELEMENT_NODE;
}

export function canFocus(target: EventTarget | null): target is HTMLElement {
  return isElement(target) && 'focus' in target && typeof target.focus==='function';
}
