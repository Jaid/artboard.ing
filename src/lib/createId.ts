/** Unlike crypto.randomUUID, getRandomValues also works outside secure contexts, like plain-HTTP previews. */
export const createId = () => crypto.getRandomValues(new Uint8Array(16)).toHex()
