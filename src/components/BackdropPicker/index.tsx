import type {CSSProperties} from 'react'

import {useId} from 'react'

import {backdropPresets, backdropStore, defaultBackdrop, setBackdrop} from '#src/lib/backdrop.ts'
import {useStore} from '#src/lib/store/index.ts'

import css from './style.module.sass'

/** a fallback for the color input while a checkerboard is chosen, which has no color of its own */
const customFallback = '#808080'

/** chooses what the collection details show behind a transparent picture: a checkerboard, a preset color or any custom color */
export default function BackdropPicker() {
  const id = useId()
  const backdrop = useStore(backdropStore, state => state.backdrop)
  const custom = !backdropPresets.some(preset => preset.value === backdrop)
  return <div className={css.picker} aria-labelledby={id} data-testid='backdrop-picker' role='group'>
    <span id={id} className={css.label} title={'Shown behind the transparent parts of the picture\nOnly for viewing; the image stays as it is.'}>Backdrop</span>
    {backdropPresets.map(preset => <button
      key={preset.value}
      className={css.swatch}
      aria-label={preset.title}
      aria-pressed={preset.value === backdrop}
      data-checkerboard={preset.value === defaultBackdrop || undefined}
      style={{'--swatch': preset.value} as CSSProperties}
      title={preset.title}
      type='button'
      onClick={() => setBackdrop(preset.value)}
    />)}
    <input className={css.custom} aria-label='Custom color' data-active={custom} title='Custom color' type='color' value={backdrop === defaultBackdrop ? customFallback : backdrop} onChange={event => setBackdrop(event.currentTarget.value)} />
  </div>
}
