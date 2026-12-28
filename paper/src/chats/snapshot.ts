// The bridge returns fresh objects even for unchanged messages. Compare all
// snapshot fields, including nested evidence and decisions without a new seq.
// Non-data props (callbacks, React elements and the live bus) keep identity.
export function sameChatData(left: unknown, right: unknown): boolean {
  if (Object.is(left,right)) {return true}
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {return false}
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((item,i) => sameChatData(item,right[i]))
  }
  if (Object.getPrototypeOf(left) !== Object.prototype || Object.getPrototypeOf(right) !== Object.prototype ||
      '$$typeof' in left || '$$typeof' in right) {return false}
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right,key)
    && sameChatData(Object.getOwnPropertyDescriptor(left,key)?.value, Object.getOwnPropertyDescriptor(right,key)?.value))
}
