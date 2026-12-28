// Abertura do player: só transform e opacity (roda no compositor), sem timers de animação.
import { For, onCleanup, onMount } from 'solid-js'
import { MSLogo } from './MSLogo'
import type { Variant } from './logos'
import './intro.css'

export interface MSIntroProps {
  /** chamado uma única vez, quando a abertura termina ou é pulada */
  onDone: () => void
  variant?: Variant
  /** 1 = 2,8 s; 2 = duas vezes mais rápido */
  speed?: number
}

const BEAMS = [-46, -38, -31, -23, -17, -10, -4, 4, 11, 18, 24, 32, 39, 46]
const COLORS = ['#e50914', '#ff4b55', '#8f0009', '#ffd7d9', '#c1000d']

export function MSIntro(props: MSIntroProps) {
  const sp = () => 1 / Math.max(0.25, props.speed ?? 1)
  let finished = false
  let safety: number | undefined
  const done = () => {
    if (finished) return
    finished = true
    props.onDone()
  }
  // Se a aba estiver oculta, animationend pode não chegar.
  onMount(() => (safety = window.setTimeout(done, 3200 * sp())))
  onCleanup(() => window.clearTimeout(safety))

  return (
    <div
      class="msi"
      style={{ '--t': String(sp()) }}
      aria-hidden="true"
      onClick={(e) => { e.stopPropagation(); done() }}
      onAnimationEnd={(e) => { if (e.target === e.currentTarget) done() }}
    >
      <div class="msi-beams">
        <For each={BEAMS}>
          {(x, i) => <i style={{ '--x': `${x}vw`, '--i': String(i() % 7), background: COLORS[i() % COLORS.length] }} />}
        </For>
      </div>
      <div class="msi-logo">
        <MSLogo variant={props.variant ?? 'logo'} intro="cascade" speed={props.speed} width="100%" label="" />
      </div>
    </div>
  )
}
