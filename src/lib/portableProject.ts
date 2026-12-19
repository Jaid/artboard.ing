import type {IngredientEvidence, ProjectDocument} from './state.ts'

import {advanceWorkspaceEpoch} from './actions.ts'
import {assets} from './assets.ts'
import {flushAutosave, getPersistedEditorState, rebuildThumbnails, resumeAutosave} from './autosave.ts'
import {createId} from './createId.ts'
import {createFileName, downloadBlob} from './exporting.ts'
import {blobToDataUrl, decodeImage} from './image.ts'
import {isRecord} from './isRecord.ts'
import {findModel, getModel} from './models/index.ts'
import {getModelSettings, saveModelSettings} from './models/settings.ts'
import {collectDocumentAssetIds, parseEditor, parseProjectDocument} from './projectSchema.ts'
import {editorStore, projectStore} from './state.ts'

const maxProjectBytes = 200_000_000
const checkProjectSize = (file: Blob) => {
  if (file.size > maxProjectBytes) {
    throw new Error('Portable projects cannot exceed 200 mb.')
  }
}

export async function serializeProject(): Promise<string> {
  const document = projectStore.state
  const editor = getPersistedEditorState()
  const records = await Promise.all([...collectDocumentAssetIds([document])].map(async id => ({
    id,
    dataUrl: await blobToDataUrl(assets.require(id).blob),
  })))
  return JSON.stringify({
    format: 'artboarding',
    version: 1,
    savedAt: Date.now(),
    document,
    editor,
    assets: records,
  })
}
export async function savePortableProject() {
  const blob = new Blob([await serializeProject()], {type: 'application/json'})
  checkProjectSize(blob)
  downloadBlob(blob, createFileName('artboarding'))
}

/** Validate and decode a user-selected file before replacing the workspace. Incoming asset IDs are remapped. */
export async function openPortableProject(file: Blob) {
  checkProjectSize(file)
  const startingDocument = projectStore.state
  const startingPrompt = editorStore.state.prompt
  const unchanged = () => projectStore.state === startingDocument && editorStore.state.prompt === startingPrompt
  const value: unknown = JSON.parse(await file.text())
  if (!isRecord(value) || value.format !== 'artboarding' || value.version !== 1 || !Array.isArray(value.assets) || value.assets.length > 4000) {
    throw new Error('Unsupported artboard.ing project format.')
  }
  const document = parseProjectDocument(value.document)
  const editor = parseEditor(value.editor)
  const ids = collectDocumentAssetIds([document])
  const raw = new Map<string, string>
  for (const entry of value.assets) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.dataUrl !== 'string' || raw.has(entry.id) || !/^data:image\/(?:jpeg|png|webp);base64,[+/0-9A-Za-z]+={0,2}$/.test(entry.dataUrl)) {
      throw new Error('Invalid or duplicate project image.')
    }
    raw.set(entry.id, entry.dataUrl)
  }
  if ([...ids].some(id => !raw.has(id))) {
    throw new Error('The project references a missing image.')
  }
  const staged: Array<{
    blob: Blob
    decoded: Awaited<ReturnType<typeof decodeImage>>
    id: string
    oldId: string
  }> = []
  try {
    for (const oldId of ids) {
      const url = raw.get(oldId)!
      const comma = url.indexOf(',')
      const bytes = Uint8Array.fromBase64(url.slice(comma + 1))
      const blob = new Blob([bytes], {type: url.slice(5, url.indexOf(';'))})
      staged.push({
        oldId,
        id: createId(),
        blob,
        decoded: await decodeImage(blob),
      })
    }
    if (!unchanged()) {
      throw new Error('The workspace changed while the project was opening. Your edits were preserved; open the file again when ready.')
    }
  } catch (error) {
    for (const entry of staged) {
      entry.decoded.bitmap.close()
    }
    throw error
  }
  const remap = new Map(staged.map(entry => [entry.oldId, entry.id]))
  // A generation’s layer and collection entry share one capture, which keeps sharing its new ID.
  const evidenceIds = new Map<string, string>
  const remapEvidence = <Evidence extends IngredientEvidence>(evidence: Evidence): Evidence => ({
    ...evidence,
    id: evidenceIds.getOrInsertComputed(evidence.id, createId),
    outputAssetId: remap.get(evidence.outputAssetId)!,
    canvasAssetId: evidence.canvasAssetId ? remap.get(evidence.canvasAssetId)! : undefined,
    referenceAssetIds: evidence.referenceAssetIds.map(id => remap.get(id)!),
  })
  const remapImage = <Image extends {
    assetId: string
    evidence?: IngredientEvidence
  }>(image: Image): Image => ({
    ...image,
    assetId: remap.get(image.assetId)!,
    ...image.evidence ? {evidence: remapEvidence(image.evidence)} : {},
  })
  const newDocument: ProjectDocument = {
    nextIngredientIndex: document.nextIngredientIndex,
    ingredients: document.ingredients.map(item => ({
      ...remapImage(item),
      id: createId(),
      ...item.sourceAssetId ? {sourceAssetId: remap.get(item.sourceAssetId)!} : {},
    })),
    layers: document.layers.map(layer => ({
      ...remapImage(layer),
      id: createId(),
      ...layer.revisions ? {revisions: layer.revisions.map(remapImage)} : {},
    })),
  }
  await assets.addAll(staged)
  const hydrated = await rebuildThumbnails(newDocument)
  if (!unchanged()) {
    throw new Error('The workspace changed while the project was opening. Your edits were preserved.')
  }
  for (const job of editorStore.state.jobs) {
    job.controller.abort()
  }
  advanceWorkspaceEpoch()
  projectStore.commit(hydrated)
  if (isRecord(value.editor) && findModel(value.editor.modelId)) {
    saveModelSettings(editor.modelId, editor)
  }
  editorStore.set({
    ...editor,
    ...getModelSettings(getModel(editor.modelId)),
    jobs: [],
    selectedLayerId: null,
    hoveredLayerId: null,
    hoveredCollectionIndex: null,
    tool: 'frame',
  })
  resumeAutosave()
  await flushAutosave()
}
