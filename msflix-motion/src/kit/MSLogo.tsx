// Compatível com Solid 1.9 e 2.x: só usa JSX, createUniqueId e innerHTML.
// Sem effects, sem timers, sem requestAnimationFrame: a animação é 100% CSS.
import { createUniqueId } from 'solid-js'
import { LOGOS, type Layer, type Variant } from './logos'
import type { Idle, Intro } from './types'
import './motion.css'

export interface MSLogoProps {
  variant?: Variant
  /** animação de entrada (roda uma vez ao montar) */
  intro?: Intro
  /** efeitos em repouso (podem ser combinados) */
  idle?: Idle[]
  /** 1 = normal, 2 = duas vezes mais rápido */
  speed?: number
  /** qualquer largura CSS: "160px", "min(80vw, 520px)" */
  width?: string
  paused?: boolean
  class?: string
  /** texto lido por leitores de tela; "" deixa o logo decorativo */
  label?: string
}

const INTRO_SECONDS: Record<Intro, number> = {
  none: 0, cascade: 1.25, zoom: 1.2, flip: 1.3, assemble: 1.3, focus: 1.4, curtain: 1.1, elastic: 1.4, trace: 2.3,
}

const maskUrl = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`

export function MSLogo(props: MSLogoProps) {
  const uid = `ml${createUniqueId()}`.replace(/[^\w-]/g, '')
  const data = () => LOGOS[props.variant ?? 'logo']
  const intro = () => props.intro ?? 'none'
  const has = (e: Idle) => props.idle?.includes(e) ?? false
  const sp = () => 1 / Math.max(0.25, props.speed ?? 1)
  const letters = () => data().layers.filter((l) => l.name !== 'hat')
  const hat = () => data().layers.find((l) => l.name === 'hat')

  const layer = (l: Layer, group: string) => {
    const mid = (letters().length - 1) / 2
    const id = `${uid}${group}${l.name}_`
    return (
      <div
        class={l.name === 'hat' ? 'ml-l ml-hat' : 'ml-l'}
        style={{
          '--i': String(l.i),
          '--c': String(Math.abs(l.i - mid)),
          '--dir': l.i % 2 ? '1' : '-1',
          'transform-origin': `${l.ox}% ${l.oy}%`,
        }}
      >
        <div class="ml-w" style={{ 'transform-origin': `${l.ox}% ${l.name === 'hat' ? l.bottom : l.oy}%` }}>
          <svg
            class="ml-s"
            viewBox={data().viewBox}
            fill="none"
            aria-hidden="true"
            innerHTML={l.svg.replaceAll('__U__', id)}
          />
        </div>
      </div>
    )
  }

  return (
    <div
      class={[
        'ml',
        `ml-in-${intro()}`,
        ...(props.idle ?? []).map((e) => `ml-idle-${e}`),
        props.paused ? 'ml-paused' : '',
        props.class ?? '',
      ].join(' ')}
      role={props.label === '' ? undefined : 'img'}
      aria-label={props.label === '' ? undefined : (props.label ?? 'MSFLIX')}
      aria-hidden={props.label === '' ? 'true' : undefined}
      style={{
        width: props.width ?? '320px',
        'aspect-ratio': `${data().w} / ${data().h}`,
        '--sp': String(sp()),
        '--intro': `${INTRO_SECONDS[intro()] * sp()}s`,
      }}
    >
      <div class="ml-breathe">
        <div class="ml-float">
          {has('halo') && <div class="ml-halo">{letters().map((l) => layer(l, 'h'))}</div>}
          {intro() === 'focus' && <div class="ml-ghost">{letters().map((l) => layer(l, 'g'))}</div>}
          <div class="ml-curtain">
            <div class="ml-curtain-in">{letters().map((l) => layer(l, 'm'))}</div>
          </div>
          {intro() === 'trace' && (
            <svg class="ml-s ml-trace" viewBox={data().viewBox} aria-hidden="true">
              {letters().map((l) => (
                <path d={l.d} transform={l.t} pathLength="1" />
              ))}
            </svg>
          )}
          {/* a onda move as letras; o brilho (máscara fixa) desalinharia, então não roda junto */}
          {has('shine') && !has('wave') && (
            <div class="ml-shine" style={{ '-webkit-mask-image': maskUrl(data().mask), 'mask-image': maskUrl(data().mask) }}>
              <span />
            </div>
          )}
          {hat() && layer(hat()!, 'm')}
        </div>
      </div>
      {has('snow') && (
        <div class="ml-snow" aria-hidden="true">
          {Array.from({ length: 18 }, (_, n) => (
            <i
              style={{
                left: `${(n * 37 + 11) % 100}%`,
                '--d': `${-((n * 13) % 40) / 10}s`,
                '--t': `${3 + (n % 5) * 0.5}s`,
                '--s': `${2 + (n % 3)}px`,
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/** Gorro de 1º de dezembro a 6 de janeiro. */
export const seasonalVariant = (d = new Date()): Variant =>
  d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6) ? 'natal' : 'logo'
