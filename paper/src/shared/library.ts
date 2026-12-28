let current: string | null = null

export function setOpenLibrary(id: string | null) { current = id }
export function openLibrary() { return current }
