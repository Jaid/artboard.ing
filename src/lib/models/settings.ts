import type {GenerationSettings, ImageModel} from './base/ImageModel.ts'

const controls = ['resolution', 'quality', 'background'] as const
const keyFor = (id: string, control: keyof GenerationSettings) => `artboarding:${control}:${id}`
// URL overrides and choices made while storage is unavailable last for this tab.
const session = new Map<string, string>
function read(key: string) {
  try {
    return session.get(key) ?? localStorage.getItem(key) ?? undefined
  } catch {}
}

/** Keep the requested tiers separate from their fallbacks until live discovery has finished. */
export const getModelSettings = (model: ImageModel, overrides: GenerationSettings = {}) => ({
  resolution: model.normalizeResolution(overrides.resolution ?? read(keyFor(model.id, 'resolution'))),
  quality: model.normalizeQuality(overrides.quality ?? read(keyFor(model.id, 'quality'))),
  background: model.normalizeBackground(overrides.background ?? read(keyFor(model.id, 'background'))),
})

/** Apply URL overrides only to the model selected at startup, without replacing the user’s preferences. */
export function overrideModelSettings(id: string, overrides: GenerationSettings) {
  for (const control of controls) {
    const value = overrides[control]
    if (value !== undefined) {
      session.set(keyFor(id, control), value)
    }
  }
}

export function saveModelSettings(id: string, settings: GenerationSettings) {
  for (const control of controls) {
    const value = settings[control]
    if (!value) {
      continue
    }
    const key = keyFor(id, control)
    try {
      localStorage.setItem(key, value)
      session.delete(key)
    } catch {
      session.set(key, value)
    }
  }
}

/** Recover choices from older autosaves without pinning defaults or reverting a more recent edit. */
export function recoverModelSettings(model: ImageModel, saved: GenerationSettings) {
  const defaults: Required<GenerationSettings> = {
    resolution: model.defaultResolution,
    quality: model.defaultQuality,
    background: model.defaultBackground,
  }
  const missing: GenerationSettings = {}
  for (const control of controls) {
    if (saved[control] !== defaults[control] && read(keyFor(model.id, control)) === undefined) {
      missing[control] = saved[control]
    }
  }
  saveModelSettings(model.id, missing)
}
