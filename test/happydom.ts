import {GlobalRegistrator} from '@happy-dom/global-registrator'
import elements from 'happy-dom/lib/config/HTMLElementConfig.js'
import ContentModel from 'happy-dom/lib/config/HTMLElementConfigContentModelEnum.js'

// Happy DOM treats selectedcontent as an unknown tag. Chrome tests cover the native option mirroring.
elements.selectedcontent = {
  className: 'HTMLElement',
  contentModel: ContentModel.anyDescendants,
}
GlobalRegistrator.register({url: 'http://localhost/'})
// Components must not reach any provider while testing.
globalThis.fetch = (async () => Response.json({error: {message: 'Offline in tests.'}}, {status: 503})) as unknown as typeof fetch
