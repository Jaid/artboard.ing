import {describe, expect, test} from 'bun:test'

import {getPersistedEditorState} from '#src/lib/autosave.ts'
import {collectDocumentAssetIds, parseEditor, parseProjectDocument} from '#src/lib/projectSchema.ts'

import {createDocument, createEvidence, createIngredient, createLayer, createRect} from './lib/fixtures.ts'

const layer = createLayer('layer', {
  assetId: 'asset',
  rect: createRect(100, 50),
})
const parseLayers = (...layers: Array<Record<string, unknown>>) => parseProjectDocument({
  ...createDocument(),
  layers,
})
describe('project validation', () => {
  test('accepts an ordinary document and drops untrusted thumbnails', () => {
    const result = parseProjectDocument(createDocument({
      layers: [layer],
      ingredients: [createIngredient(2, {thumbnail: 'https://not-loaded.invalid'})],
      nextIngredientIndex: 3,
    }))
    expect(result.ingredients[0].thumbnail).toBe('')
    expect(result.nextIngredientIndex).toBe(3)
  })
  test('rejects duplicate layer identifiers', () => {
    expect(() => parseLayers(layer, layer)).toThrow()
  })
  test('rejects invalid geometry, masks and generated rotations', () => {
    for (const invalid of [{rect: createRect(0, 50)}, {area: 1.1}, {
      kind: 'generated',
      evidence: createEvidence('a'),
      rotation: 10,
    }]) {
      expect(() => parseLayers({
        ...layer,
        ...invalid,
      })).toThrow()
    }
  })
  test('collection numbers cannot be reused by a stale or missing counter', () => {
    const ingredients = [createIngredient(5)]
    expect(() => parseProjectDocument({
      layers: [],
      ingredients,
      nextIngredientIndex: 3,
    })).toThrow()
    expect(() => parseProjectDocument({
      layers: [],
      ingredients,
    })).toThrow()
  })
  test('kinds must be strings and generations require a capture', () => {
    for (const kind of [undefined, 'unknown', ['import'], 'generated']) {
      expect(() => parseLayers({
        ...layer,
        kind,
      })).toThrow()
      expect(() => parseProjectDocument({
        ...createDocument({nextIngredientIndex: 2}),
        ingredients: [{
          ...createIngredient(1),
          kind,
        }],
      })).toThrow()
    }
  })
  test('generated entries keep their request capture and its images, transforms without a frame', () => {
    const capture = {...createEvidence('transform', {
      outputAssetId: 'asset-1',
      referenceAssetIds: ['sent-reference'],
      background: 'transparent',
    }), frame: undefined}
    const document = createDocument({ingredients: [createIngredient(1, {
      kind: 'generated',
      evidence: capture,
    }), createIngredient(2, {
      assetId: 'out-turned',
      sourceAssetId: 'out-canvas',
      rotation: 90,
      kind: 'generated',
      evidence: createEvidence('canvas', {
        canvasAssetId: 'captured-canvas',
        outputAssetId: 'out-canvas',
      }),
    }), createIngredient(3, {
      assetId: 'recreated-from-turned-layer',
      kind: 'generated',
      evidence: createEvidence('another-shot'),
    })]})
    const parsed = parseProjectDocument(structuredClone(document))
    expect(parsed.ingredients.map(item => item.evidence)).toEqual(document.ingredients.map(item => item.evidence))
    expect(collectDocumentAssetIds([parsed])).toEqual(new Set(['asset-1', 'captured-canvas', 'out-canvas', 'out-turned', 'out-another-shot', 'recreated-from-turned-layer', 'sent-reference']))
  })
  test('only generated entries can have captures and transforms must retain their original output', () => {
    const evidence = {
      ...createEvidence('a', {outputAssetId: 'asset-1'}),
      frame: undefined,
    }
    for (const ingredient of [{
      ...createIngredient(1),
      evidence,
    }, createIngredient(1, {
      kind: 'generated',
      evidence: {
        ...evidence,
        outputAssetId: 'elsewhere',
      },
    })]) {
      expect(() => parseProjectDocument({
        ...createDocument({nextIngredientIndex: 2}),
        ingredients: [ingredient],
      })).toThrow()
    }
  })
  test('only generated layers accept captures and their frame is required', () => {
    const evidence = createEvidence('a')
    const generated = {
      ...layer,
      kind: 'generated',
    }
    expect(parseLayers({
      ...generated,
      evidence,
    }).layers[0].evidence?.frame).toEqual(createRect(100, 100))
    expect(() => parseLayers({
      ...generated,
      evidence: {
        ...evidence,
        frame: undefined,
      },
    })).toThrow()
    expect(() => parseLayers({
      ...layer,
      evidence,
    })).toThrow()
  })
  test('hidden layers still keep their source images reachable', () => {
    expect([...collectDocumentAssetIds([createDocument({layers: [{
      ...layer,
      visible: false,
    }]})])]).toEqual(['asset'])
  })
  test('the editor state round-trips and incomplete states are rejected', () => {
    const editor = getPersistedEditorState()
    expect(parseEditor(structuredClone(editor))).toEqual(editor)
    for (const key of Object.keys(editor)) {
      const incomplete: Record<string, unknown> = {...editor}
      delete incomplete[key]
      expect(() => parseEditor(incomplete)).toThrow()
    }
  })
  test('recorded background modes must not be empty', () => {
    expect(() => parseLayers({
      ...layer,
      kind: 'generated',
      evidence: createEvidence('a', {background: ''}),
    })).toThrow()
  })
  test('persisted shot counts must be whole numbers within the supported range', () => {
    const editor = getPersistedEditorState()
    for (const shots of [0, 9, 1.5, '2']) {
      expect(() => parseEditor({
        ...editor,
        shots,
      })).toThrow()
    }
  })
})
