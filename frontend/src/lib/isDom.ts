/** Narrow DOM values using the owning window's prototype. */
export function isDom<T extends object>(value: unknown, owner: { prototype: T }): value is T {
  return value !== null && typeof value === 'object' && Object.prototype.isPrototypeOf.call(owner.prototype, value);
}

/** Elements used by the keyboard and selection event handlers in this window. */
export function isElement(value: unknown): value is Element {
  return isDom(value, Element);
}

export function isNode(value: unknown): value is Node {
  return isDom(value, Node);
}
