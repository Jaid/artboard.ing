import {Store} from './store/index.ts'

export type BackdropPreset = {
  title: string
  value: string
}

/** the checkerboard and solid colors the collection details offer behind transparent pictures, like the background presets of Debackground */
export const backdropPresets: ReadonlyArray<BackdropPreset> = [
  {
    title: 'Checkerboard',
    value: 'checkerboard',
  },
  {
    title: 'Black',
    value: '#000000',
  },
  {
    title: 'Dark gray',
    value: '#202020',
  },
  {
    title: 'Gray',
    value: '#808080',
  },
  {
    title: 'Light gray',
    value: '#c0c0c0',
  },
  {
    title: 'White',
    value: '#ffffff',
  },
  {
    title: 'Red',
    value: '#ff0000',
  },
  {
    title: 'Orange',
    value: '#ff8000',
  },
  {
    title: 'Yellow',
    value: '#ffff00',
  },
  {
    title: 'Green',
    value: '#00ff00',
  },
  {
    title: 'Cyan',
    value: '#00ffff',
  },
  {
    title: 'Blue',
    value: '#0000ff',
  },
  {
    title: 'Violet',
    value: '#8000ff',
  },
  {
    title: 'Magenta',
    value: '#ff00ff',
  },
]
export const defaultBackdrop = 'checkerboard'
const storageKey = 'artboarding:backdrop'
const hexColor = /^#[\da-f]{6}$/

/** the checkerboard or an opaque color in the #rrggbb notation a color input reports; anything else falls back to the checkerboard */
export const normalizeBackdrop = (value: string | null | undefined) => {
  const normalized = value?.toLowerCase()
  return normalized && (normalized === defaultBackdrop || hexColor.test(normalized)) ? normalized : defaultBackdrop
}
const read = () => {
  try {
    return normalizeBackdrop(localStorage.getItem(storageKey))
  } catch {
    return defaultBackdrop
  }
}
/** what the collection details show behind transparent pictures; only for viewing, it never changes an image */
export const backdropStore = new Store({backdrop: read()})
export function setBackdrop(value: string) {
  const backdrop = normalizeBackdrop(value)
  backdropStore.set({backdrop})
  try {
    localStorage.setItem(storageKey, backdrop)
  } catch {}
}
