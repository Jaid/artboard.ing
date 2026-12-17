import type {RatioString} from '#src/lib/ratio.ts'
import type {InputImageLimits} from '../inputLimits.ts'
import type {ModelIcon} from '../modelTraits.ts'

import {defaultInputLimits} from '../inputLimits.ts'

export type GenerationSettings = {
  quality?: string
  resolution?: string
}

// Live discovery need not list the tiers in ascending order. Flux mixes pixel counts and K tiers.
const qualityLevels = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal']
const resolutionSize = (tier: string) => Number.parseFloat(tier) * (/k$/i.test(tier) ? 1024 : 1) || 0

/**
 * an image generation model reachable through OpenRouter’s Image API
 *
 * Capabilities mirror the per-model `supported_parameters` from https://openrouter.ai/api/v1/images/models.
 */
export abstract class ImageModel {
  abstract readonly aspectRatios: ReadonlyArray<RatioString>
  abstract readonly icon: ModelIcon | undefined
  abstract readonly id: string
  abstract readonly maxReferences: number
  /** short hint shown in the model picker */
  abstract readonly note: string
  /** quality levels accepted by the endpoint, empty if the parameter is unsupported */
  abstract readonly qualities: ReadonlyArray<string>
  /** resolution tiers accepted by the endpoint, empty if the parameter is unsupported */
  abstract readonly resolutions: ReadonlyArray<string>
  abstract readonly title: string
  abstract readonly vendor: string
  get defaultQuality() {
    const levels = this.qualities
    return qualityLevels.find(level => levels.includes(level)) ?? levels.findLast(level => level !== 'auto') ?? levels.at(-1) ?? ''
  }
  get defaultResolution() {
    return this.resolutions.reduce((best, tier) => (resolutionSize(tier) >= resolutionSize(best) ? tier : best), '')
  }
  /** what the model accepts as input images; images beyond these limits are recoded before they are sent */
  get inputLimits(): InputImageLimits {
    return defaultInputLimits
  }
  /** the model slug without its vendor prefix */
  get shortId() {
    return this.id.slice(this.id.indexOf('/') + 1)
  }

  /** request body fields that are passed through to OpenRouter in addition to model, prompt, aspect ratio and references */
  getRequestOptions(settings: GenerationSettings): Record<string, string> {
    const options: Record<string, string> = {}
    const resolution = this.normalizeResolution(settings.resolution)
    if (resolution) {
      options.resolution = resolution
    }
    const quality = this.normalizeQuality(settings.quality)
    if (quality) {
      options.quality = quality
    }
    return options
  }

  normalizeQuality(quality?: string) {
    if (quality && this.qualities.includes(quality)) {
      return quality
    }
    return this.defaultQuality
  }

  normalizeResolution(resolution?: string) {
    if (resolution && this.resolutions.includes(resolution)) {
      return resolution
    }
    return this.defaultResolution
  }

  supportsRatio(ratio: string) {
    return this.aspectRatios.includes(ratio as RatioString)
  }
}
