import type {RatioString} from '../ratio.ts'
import type {InputImageLimits} from './inputLimits.ts'

import bytedanceIcon from '@lobehub/icons-static-svg/icons/bytedance-color.svg'
import fluxIcon from '@lobehub/icons-static-svg/icons/flux.svg'
import geminiIcon from '@lobehub/icons-static-svg/icons/gemini-color.svg'
import grokIcon from '@lobehub/icons-static-svg/icons/grok.svg'
import museIcon from '@lobehub/icons-static-svg/icons/muse-color.svg'
import nanoBananaIcon from '@lobehub/icons-static-svg/icons/nanobanana-color.svg'
import openAiIcon from '@lobehub/icons-static-svg/icons/openai.svg'
import {minimatch} from 'minimatch'

import {parseRatio} from '../ratio.ts'

/** the current values of a model’s controls, as they are about to be sent */
export type ModelControlValues = {
  aspectRatio?: string
  quality?: string
  resolution?: string
}
/** Receives an outgoing request body and returns the body that is actually sent. */
export type ModelHook = (body: Record<string, unknown>, controls: ModelControlValues) => Record<string, unknown>
export type ModelIcon = {
  /** drawn in the text color instead of its own colors */
  monochrome?: boolean
  /** URL of an SVG */
  url: string
}
export type ModelTraits = {
  /** values offered in the controls, replacing the catalog values of the same parameter */
  controls?: {
    quality?: ReadonlyArray<string>
    resolution?: ReadonlyArray<string>
  }
  hook?: ModelHook
  icon?: ModelIcon
  /** documented limits of the provider for input images; unlike ratios, controls and reference limits, they apply to OpenRouter as well, and limits the catalog declares win over them */
  inputs?: Partial<InputImageLimits>
  /** the most input images the endpoint accepts, replacing the catalog limit */
  maxReferences?: number
  /** minimatch pattern of the model ID */
  pattern: string
  ratios?: ReadonlyArray<RatioString>
  title?: string
  /** the model maker */
  vendor?: string
}

const gptImageSizeStep = 16
const gptImageMaxEdge = 3840
const gptImageMaxPixels = 8_294_400
const gptImageTierPixels: Record<string, number> = {
  '1K': 1024 * 1024,
  '2K': 2048 * 2048,
  '4K': gptImageMaxPixels,
}
/**
 * the `WIDTHxHEIGHT` size of a GPT Image 2.5/2.6 model for an aspect and a resolution tier
 *
 * Both edges are multiples of 16, no edge exceeds 3840 px and the area stays at most 8,294,400 px, as the OpenAI Images API demands. The aspect itself must already lie between 1:3 and 3:1.
 */
export const getGptImageSize = (aspect: number, resolution: string) => {
  const pixels = gptImageTierPixels[resolution] ?? gptImageTierPixels['1K']
  const unclampedWidth = Math.sqrt(pixels * aspect)
  const unclampedHeight = unclampedWidth / aspect
  const scale = Math.min(1, gptImageMaxEdge / Math.max(unclampedWidth, unclampedHeight))
  const exactWidth = unclampedWidth * scale
  const exactHeight = unclampedHeight * scale
  const snap = (edge: number) => Math.max(gptImageSizeStep, Math.round(edge / gptImageSizeStep) * gptImageSizeStep)
  let width = snap(exactWidth)
  let height = snap(exactHeight)
  if (width * height > gptImageMaxPixels || Math.max(width, height) > gptImageMaxEdge) {
    width = Math.floor(exactWidth / gptImageSizeStep) * gptImageSizeStep
    height = Math.floor(exactHeight / gptImageSizeStep) * gptImageSizeStep
  }
  return `${width}x${height}`
}
const museImageMaxPixels = 4_608_000
const museImageCountingStep = 16
/** Meta counts each edge rounded up to a multiple of 16 against the pixel budget. */
const getMuseImageCountedPixels = (width: number, height: number) => Math.ceil(width / museImageCountingStep) * museImageCountingStep * Math.ceil(height / museImageCountingStep) * museImageCountingStep
/**
 * the largest `WIDTHxHEIGHT` size Muse Image 2 accepts for an aspect
 *
 * Meta returns any size exactly as asked, as long as both edges rounded up to multiples of 16 span at most 4,608,000 px. The longer edge is the shorter one scaled by the aspect and rounded to whole pixels, so the shape is off by at most half a pixel. The aspect itself must lie between 1:4 and 4:1.
 */
export const getMuseImageSize = (aspect: number) => {
  const stretch = Math.max(aspect, 1 / aspect)
  // Both edges only grow with the shorter one, so counting down from just above the budget finds the largest size that fits.
  let shortEdge = Math.ceil(Math.sqrt(museImageMaxPixels / stretch)) + 1
  let longEdge = Math.round(shortEdge * stretch)
  while (shortEdge > 1 && getMuseImageCountedPixels(shortEdge, longEdge) > museImageMaxPixels) {
    shortEdge--
    longEdge = Math.round(shortEdge * stretch)
  }
  return aspect >= 1 ? `${longEdge}x${shortEdge}` : `${shortEdge}x${longEdge}`
}
const omit = (body: Record<string, unknown>, keys: ReadonlyArray<string>) => Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key)))
/** OpenAI’s Images API takes the shape as one pixel size and rejects aspect_ratio and resolution. */
const gptImageSizeHook: ModelHook = (body, {aspectRatio, resolution}) => ({
  ...omit(body, ['aspect_ratio', 'resolution']),
  ...aspectRatio && resolution ? {size: getGptImageSize(parseRatio(aspectRatio), resolution)} : {},
})
/** Gemini’s thinking level is set through reasoning_effort, which CLIProxyAPI turns into thinkingConfig.thinkingLevel. */
const geminiThinkingHook: ModelHook = (body, {quality}) => ({
  ...omit(body, ['quality']),
  ...quality ? {reasoning_effort: quality} : {},
})
/** Muse Image 2 takes the shape as an exact pixel size, always the largest one for the ratio, and refers to input images as @Image1, @Image2 and so on. */
const museImageHook: ModelHook = (body, {aspectRatio}) => ({
  ...omit(body, ['aspect_ratio', 'resolution', 'quality']),
  ...typeof body.prompt === 'string' ? {prompt: body.prompt.replaceAll(/\[image (?<number>\d+)\]/gu, '@Image$<number>')} : {},
  ...aspectRatio ? {size: getMuseImageSize(parseRatio(aspectRatio))} : {},
})

/**
 * what is known about models, keyed by minimatch patterns of the model ID
 *
 * Every matching entry applies; for each field, the earliest entry that sets it wins, so specific models come before their families. Vendor, title, icon and input limits always apply. Ratios, controls and reference limits replace the catalog values only while ai_endpoint is set, because they describe what the endpoint is documented or tested to honor – CLIProxyAPI silently answers some catalog ratios with a square. The hook edits each request to the endpoint.
 */
export const modelTraits: ReadonlyArray<ModelTraits> = [
  {
    // CLIProxyAPI hands image_config and reasoning_effort to Gemini as imageConfig and thinkingLevel, but its quota of 12 images per 5 hours left no room for testing, so these were tested on 2026-12-10 through OpenRouter’s chat endpoint, which takes the same fields: 1:8, 8:1, 4:1 and 21:9 came back exact at 1K (352×2816 to 2816×352 px), 16:9 at 2K was 2720×1530 px, at 4K 5440×3060 px and at 8K 10880×6120 px. CLIProxyAPI passes image_size on unchecked (source as of 2026-11-23).
    pattern: '{,*/}gemini-nano-banana-3',
    title: 'Nano Banana 3',
    ratios: ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'],
    // Of the thinking levels, only minimal (300 thinking tokens, 5 s) and high (1600, 10 s) differ; low, medium and xhigh think like high.
    controls: {
      resolution: ['1K', '2K', '4K', '8K'],
      quality: ['minimal', 'high'],
    },
    hook: geminiThinkingHook,
  },
  {
    // Supported ratios, sizes and qualities as documented by OpenAI. Tested through CLIProxyAPI with ChatGPT OAuth on 2026-11-23: only the ratio written into the prompt is honored.
    pattern: '{,*/}gpt-image-2.6-sunburst',
    title: 'GPT Image 2.6 Sunburst',
    ratios: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '4:5', '5:4', '1:2', '2:1', '9:21', '21:9', '1:3', '3:1'],
    controls: {
      resolution: ['1K', '2K', '4K'],
      quality: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
    hook: gptImageSizeHook,
  },
  {
    // Rechecked on 2026-11-13 against CLIProxyAPI: these nine ratios match exactly; 9:19.5, 19.5:9, 1:2 and 2:1 return 1024×1024.
    pattern: '{,*/}grok-imagine-image-2.0',
    title: 'Grok Imagine 2.0',
    ratios: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '9:20', '20:9'],
    // 1K and 2K tested on 2026-11-13. Quality tested on 2026-11-23: auto is billed and as fast as low, medium costs 1.5× and took 34 s instead of 5 s, high returns 400.
    controls: {
      resolution: ['1K', '2K'],
      quality: ['auto', 'low', 'medium'],
    },
  },
  {
    // Meta documents any ratio from 1:4 to 4:1, up to 4,608,000 px and 10 input images, with neither quality nor reasoning control. Tested through CLIProxyAPI’s muse-image plugin on 2026-12-17: each of these ratios came back exactly at its largest size, from 1072×4288 to 4288×1072 px (2848×1602 px for 16:9), also for an edit of two images; one pixel more returns 400 (checked for 1:1, 3:2 and 4:1).
    pattern: '{,*/}muse-image-2.0',
    title: 'Muse Image 2.0',
    ratios: ['1:4', '1:3', '9:21', '1:2', '9:16', '2:3', '5:7', '3:4', '4:5', '1:1', '5:4', '4:3', '7:5', '3:2', '16:9', '2:1', '21:9', '3:1', '4:1'],
    maxReferences: 10,
    hook: museImageHook,
  },
  // Retired models keep their titles, so layers and collection items made with them stay readable.
  {
    pattern: '{,*/}muse-image-1.0',
    title: 'Muse Image 1.0',
  },
  {
    pattern: '{,*/}gemini-nano-banana-2.1',
    title: 'Nano Banana 2.1',
  },
  {
    pattern: '{,*/}gemini-3.1-flash-image',
    title: 'Gemini 3.1 Flash Image',
  },
  {
    pattern: '{,*/}gemini-nano-banana-*',
    icon: {url: nanoBananaIcon},
  },
  {
    pattern: '{,*/}gemini-*',
    vendor: 'Google',
    icon: {url: geminiIcon},
  },
  {
    pattern: '{,*/}gpt-image-*',
    vendor: 'OpenAI',
    icon: {
      url: openAiIcon,
      monochrome: true,
    },
  },
  {
    pattern: '{,*/}grok-imagine-*',
    vendor: 'xAI',
    icon: {
      url: grokIcon,
      monochrome: true,
    },
  },
  {
    // as declared by OpenRouter’s live discovery on 2026-12-17, which the bundled snapshot predates
    pattern: '{,*/}flux-3-*',
    inputs: {
      maxPixels: 16_777_216,
      minEdge: 256,
    },
  },
  {
    pattern: '{,*/}flux-*',
    vendor: 'Black Forest Labs',
    icon: {
      url: fluxIcon,
      monochrome: true,
    },
  },
  {
    pattern: '{,*/}seedream-*',
    vendor: 'ByteDance',
    icon: {url: bytedanceIcon},
    // BytePlus documents 30 MB, at most 6000×6000 px and edges longer than 14 px per input image for Seedream 4.0 to 5.5.
    inputs: {
      maxPixels: 36_000_000,
      minEdge: 15,
    },
  },
  {
    pattern: '{,*/}muse-*',
    vendor: 'Meta',
    icon: {url: museIcon},
  },
]

const traitsCache = new Map<string, ModelTraits | undefined>
/** the merged traits of every entry matching the model ID, with the pattern of the most specific one */
export const findModelTraits = (modelId: string) => traitsCache.getOrInsertComputed(modelId, id => {
  const matching = modelTraits.filter(entry => minimatch(id, entry.pattern))
  return matching.length ? Object.assign({}, ...matching.toReversed()) as ModelTraits : undefined
})
