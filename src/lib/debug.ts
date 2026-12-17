import * as actions from './actions.ts'
import {assets} from './assets.ts'
import {flushAutosave, persistenceStore} from './autosave.ts'
import {renderRegion} from './composite.ts'
import {getExportFormats, getExportPlan, renderExport} from './exporting.ts'
import {generate, prepareGeneration} from './generation.ts'
import {encodeCanvas} from './image.ts'
import {defaultInputLimits} from './models/index.ts'
import {openPortableProject, serializeProject} from './portableProject.ts'
import {editorStore, projectStore} from './state.ts'
import {detectTransparency} from './transparency/index.ts'
import {encodeUpstreamImages} from './upstreamImages.ts'
import {captureCanvasSnapshot, newProject} from './workspaceIO.ts'

/** Local inspection interface, enabled in development or with ?debug=true. Contains no credentials. */
export const debugHandle = {
  actions,
  assets,
  editorStore,
  projectStore,
  renderExport,
  renderRegion,
  getExportFormats,
  getExportPlan,
  generate,
  newProject,
  captureCanvasSnapshot,
  openPortableProject,
  serializeProject,
  flushAutosave,
  persistenceStore,
  detectTransparency,
  defaultInputLimits,
  encodeUpstreamImages,
  previewRequest: async () => {
    const {compiled, model, rendered} = prepareGeneration()
    return {
      model: model.id,
      text: compiled.text,
      sources: compiled.sources,
      errors: compiled.errors,
      canvas: rendered ? await encodeCanvas(rendered.canvas) : undefined,
      emptyFraction: rendered?.emptyFraction,
    }
  },
}
declare global {
  var artboarding: typeof debugHandle | undefined
}
export const installDebugHandle = () => {
  globalThis.artboarding = debugHandle
}
