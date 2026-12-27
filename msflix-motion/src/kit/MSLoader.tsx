import { MSLogo } from './MSLogo'
import './motion.css'
import type { Variant } from './logos'
import type { LoaderKind } from './types'

export interface MSLoaderProps {
  kind?: LoaderKind
  variant?: Variant
  width?: string
  speed?: number
  /** 0..1 — usado por "fill" e "bar"; sem valor = indeterminado */
  progress?: number
  /** só aparece depois de N ms (evita "piscar" em buffers curtos) */
  delay?: number
  fullscreen?: boolean
  paused?: boolean
  label?: string
  class?: string
}

export function MSLoader(props: MSLoaderProps) {
  const kind = () => props.kind ?? 'wave'
  const variant = () => props.variant ?? (kind() === 'ring' ? 'icon' : 'logo')
  const width = () => props.width ?? (variant() === 'icon' ? '96px' : 'min(60vw, 300px)')
  const determinate = () => props.progress !== undefined
  const p = () => Math.min(1, Math.max(0, props.progress ?? 0))
  const logo = (extra = '') => <MSLogo variant={variant()} width="100%" label="" class={extra} />

  return (
    <div
      class={[
        'mld',
        `mld-${kind()}`,
        determinate() ? 'mld-det' : '',
        props.fullscreen ? 'mld-full' : '',
        props.paused ? 'ml-paused' : '',
        props.class ?? '',
      ].join(' ')}
      role={determinate() ? 'progressbar' : 'status'}
      aria-label={props.label ?? 'Carregando'}
      aria-valuenow={determinate() ? Math.round(p() * 100) : undefined}
      style={{
        '--sp': String(1 / Math.max(0.25, props.speed ?? 1)),
        '--p': String(p()),
        '--delay': `${props.delay ?? 0}ms`,
      }}
    >
      <div class="mld-box" style={{ width: width() }}>
        {kind() === 'fill' ? (
          <>
            <div class="mld-dim">{logo()}</div>
            <div class="mld-clip">
              <div class="mld-clip-in">{logo()}</div>
            </div>
          </>
        ) : kind() === 'sweep' ? (
          <>
            <div class="mld-dim">{logo()}</div>
            <div class="mld-sweeper">
              <div class="mld-sweeper-in">{logo()}</div>
            </div>
          </>
        ) : (
          logo()
        )}
        {kind() === 'bar' && (
          <div class="mld-track">
            <span />
          </div>
        )}
        {kind() === 'ring' && <div class="mld-arc" />}
        {kind() === 'pulse' && (
          <>
            <div class="mld-wavering" />
            <div class="mld-wavering" />
          </>
        )}
        {kind() === 'dots' && (
          <div class="mld-trio">
            <i />
            <i />
            <i />
          </div>
        )}
      </div>
    </div>
  )
}
