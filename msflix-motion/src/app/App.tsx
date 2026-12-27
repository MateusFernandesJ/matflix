import { For, Show, createSignal, createMemo, createEffect } from 'solid-js'
import { MSLogo, MSLoader, MSSkeleton, seasonalVariant, type Variant, type Intro, type Idle, type LoaderKind } from '../kit'

const VARIANTS: [Variant, string][] = [['logo', 'Logo'], ['natal', 'Natal'], ['icon', 'Ícone']]
const INTROS: [Intro, string][] = [
  ['cascade', 'Cascata'], ['zoom', 'Zoom cinema'], ['flip', 'Giro 3D'], ['assemble', 'Montagem'], ['focus', 'Foco'],
  ['curtain', 'Cortina'], ['elastic', 'Elástico'], ['trace', 'Traço neon'], ['none', 'Sem entrada'],
]
const IDLES: [Idle, string][] = [
  ['shine', 'Brilho'], ['breathe', 'Respiração'], ['halo', 'Aura'], ['float', 'Flutuar'], ['wave', 'Onda'], ['hat', 'Gorro balançando'], ['snow', 'Neve'],
]
const LOADERS: [LoaderKind, string][] = [
  ['wave', 'Onda de letras'], ['fill', 'Preenchimento'], ['sweep', 'Varredura de luz'], ['bar', 'Barra'],
  ['ring', 'Anel (buffer)'], ['pulse', 'Pulso'], ['dots', 'Três pontos'],
]
const VIEWS = [['stage', 'Logo'], ['nav', 'Navbar'], ['splash', 'Splash'], ['player', 'Player'], ['catalog', 'Catálogo']] as const
const BGS = [['#0b0b0d', 'Preto'], ['#1c1c22', 'Grafite'], ['#1a0507', 'Vinho'], ['#f4f4f5', 'Claro']] as const

function Chips<T extends string>(p: { items: readonly (readonly [T, string])[]; on: (v: T) => boolean; pick: (v: T) => void; disabled?: (v: T) => boolean }) {
  return (
    <div class="chips">
      <For each={p.items}>
        {([v, label]) => (
          <button type="button" class="chip" aria-pressed={p.on(v)} disabled={p.disabled?.(v)} onClick={() => p.pick(v)}>
            {label}
          </button>
        )}
      </For>
    </div>
  )
}

export default function App() {
  const [variant, setVariant] = createSignal<Variant>(seasonalVariant())
  const [intro, setIntro] = createSignal<Intro>('cascade')
  const [idle, setIdle] = createSignal<Idle[]>(['shine'])
  const [kind, setKind] = createSignal<LoaderKind>('wave')
  const [speed, setSpeed] = createSignal(1)
  const [size, setSize] = createSignal(420)
  const [bg, setBg] = createSignal<string>(BGS[0][0])
  const [paused, setPaused] = createSignal(false)
  const [view, setView] = createSignal<(typeof VIEWS)[number][0]>('stage')
  const [auto, setAuto] = createSignal(true)
  const [progress, setProgress] = createSignal(60)
  const [run, setRun] = createSignal(1)
  const [copied, setCopied] = createSignal('')
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const replay = () => setRun((n) => n + 1)
  // mantém as escolhas quando a prévia online é atualizada (não existe no seu build)
  const hot = (window as any).claude?.hot
  const restore = (d: any) => { if (!d?.v) return; setVariant(d.v); setIntro(d.n); setIdle(d.i); setKind(d.k); setSpeed(d.s); setSize(d.z); setBg(d.b) }
  if (hot?.ready) hot.ready(restore); else restore(hot?.data)
  createEffect(() => {
    const state = { v: variant(), n: intro(), i: idle(), k: kind(), s: speed(), z: size(), b: bg() }
    hot?.snapshot?.(() => state)
  })
  const choose = <T,>(set: (v: T) => void, v: T) => { set(v as never); replay() }
  // o gorro só existe na versão de Natal; a onda e o brilho não rodam juntos
  const activeIdle = createMemo(() => idle().filter((e) => (e !== 'hat' || variant() === 'natal') && (e !== 'shine' || !idle().includes('wave'))))
  const toggleIdle = (e: Idle) => {
    let next = idle().includes(e) ? idle().filter((x) => x !== e) : [...idle(), e]
    if (next.includes(e) && e === 'wave') next = next.filter((x) => x !== 'shine')
    if (next.includes(e) && e === 'shine') next = next.filter((x) => x !== 'wave')
    setIdle(next)
  }
  const usesProgress = () => kind() === 'fill' || kind() === 'bar'
  const prog = () => (usesProgress() && !auto() ? progress() / 100 : undefined)
  const loaderVariant = () => (kind() === 'ring' ? 'icon' : variant())

  const code = createMemo(() => {
    const idleTxt = activeIdle().map((e) => `'${e}'`).join(', ')
    return `import { MSLogo, MSLoader } from './kit'

<MSLogo
  variant="${variant()}"
  intro="${intro()}"
  idle={[${idleTxt}]}
  speed={${speed()}}
  width="min(80vw, ${size()}px)"
/>

<MSLoader
  kind="${kind()}"
  variant="${loaderVariant()}"
  speed={${speed()}}${prog() !== undefined ? `\n  progress={${prog()!.toFixed(2)}} // troque pelo seu signal` : ''}${kind() === 'ring' ? '\n  delay={250}' : ''}
/>`
  })

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code())
      setCopied('Copiado')
    } catch {
      const r = document.createRange()
      r.selectNodeContents(document.getElementById('code')!)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(r)
      setCopied('Selecionado: copie manualmente')
    }
    setTimeout(() => setCopied(''), 2500)
  }

  // remonta (e reinicia a entrada) sempre que run() muda
  const logo = (width: string) => (
    <Show when={run()} keyed>
      {(_) => <MSLogo variant={variant()} intro={intro()} idle={activeIdle()} speed={speed()} width={width} paused={paused()} />}
    </Show>
  )
  const loader = (width?: string) => (
    <MSLoader kind={kind()} variant={loaderVariant()} speed={speed()} progress={prog()} width={width} paused={paused()} />
  )

  return (
    <main>
      <header>
        <h1>MSFLIX <span>motion</span></h1>
        <p>Escolha o logo, a entrada, o repouso e o loading. O código para o seu projeto aparece no fim.</p>
        <Show when={reduced}>
          <p class="warn">Seu aparelho está com “reduzir movimento” ativado, por isso as animações ficam paradas aqui.</p>
        </Show>
      </header>

      <section class="preview">
        <div class="tabs" role="tablist">
          <For each={VIEWS}>
            {([v, label]) => (
              <button type="button" role="tab" aria-selected={view() === v} onClick={() => { setView(v); replay() }}>{label}</button>
            )}
          </For>
        </div>

        <div class="stage" classList={{ light: bg() === '#f4f4f5' }} style={{ background: bg() }}>
          <Show when={view() === 'stage'}>
            <div class="duo">
              <figure><div class="slot">{logo(variant() === 'icon' ? `min(38%, ${Math.round(size() * 0.5)}px, 210px)` : `min(88%, ${size()}px)`)}</div><figcaption>Entrada + repouso</figcaption></figure>
              <figure><div class="slot">{loader(loaderVariant() === 'icon' ? 'min(24%, 84px)' : 'min(58%, 230px)')}</div><figcaption>Loading</figcaption></figure>
            </div>
          </Show>
          <Show when={view() === 'nav'}>
            <div class="mock nav">
              <div class="bar">{logo(variant() === 'icon' ? '46px' : '128px')}<span>Início</span><span>Séries</span><span>Filmes</span></div>
              <div class="hero" />
            </div>
          </Show>
          <Show when={view() === 'splash'}>
            <div class="mock phone">
              {logo(variant() === 'icon' ? '110px' : '200px')}
              <MSLoader kind="bar" variant="icon" width="120px" speed={speed()} paused={paused()} class="only-track" />
            </div>
          </Show>
          <Show when={view() === 'player'}>
            <div class="mock player">
              {loader(loaderVariant() === 'icon' ? '84px' : 'min(55%, 200px)')}
              <div class="seek"><i /></div>
            </div>
          </Show>
          <Show when={view() === 'catalog'}>
            <div class="mock cat">
              {logo(variant() === 'icon' ? '48px' : '130px')}
              <MSSkeleton count={8} />
            </div>
          </Show>
        </div>

        <div class="actions">
          <button type="button" class="primary" onClick={replay}>Repetir entrada</button>
          <button type="button" class="chip" aria-pressed={paused()} onClick={() => setPaused(!paused())}>{paused() ? 'Continuar' : 'Pausar'}</button>
        </div>
      </section>

      <section class="controls">
        <h2>Logo</h2>
        <Chips items={VARIANTS} on={(v) => variant() === v} pick={(v) => choose(setVariant, v)} />
        <h2>Entrada</h2>
        <Chips items={INTROS} on={(v) => intro() === v} pick={(v) => { choose(setIntro, v); if (view() === 'player') setView('stage') }} />
        <Show when={intro() === 'trace'}>
          <p class="note">Traço neon redesenha o contorno a cada quadro (usa a thread principal por cerca de 2 s). As outras entradas usam só transform e opacity.</p>
        </Show>
        <h2>Parado (pode combinar)</h2>
        <Chips items={IDLES} on={(v) => activeIdle().includes(v)} pick={toggleIdle} disabled={(v) => v === 'hat' && variant() !== 'natal'} />
        <h2>Loading</h2>
        <Chips items={LOADERS} on={(v) => kind() === v} pick={(v) => { setKind(v); if (view() !== 'stage' && view() !== 'player') setView('stage') }} />
        <Show when={usesProgress()}>
          <label class="row"><input type="checkbox" checked={auto()} onChange={(e) => setAuto(e.currentTarget.checked)} /> Indeterminado</label>
          <Show when={!auto()}>
            <label class="row">Progresso {progress()}%
              <input type="range" min="0" max="100" value={progress()} onInput={(e) => setProgress(+e.currentTarget.value)} />
            </label>
          </Show>
        </Show>
        <h2>Ajustes</h2>
        <label class="row">Velocidade {speed()}×
          <input type="range" min="0.5" max="2" step="0.25" value={speed()} onInput={(e) => setSpeed(+e.currentTarget.value)} onChange={replay} />
        </label>
        <label class="row">Tamanho {size()}px
          <input type="range" min="180" max="520" step="10" value={size()} onInput={(e) => setSize(+e.currentTarget.value)} />
        </label>
        <div class="chips" aria-label="Fundo">
          <For each={BGS}>
            {([c, label]) => <button type="button" class="chip swatch" aria-pressed={bg() === c} onClick={() => setBg(c)}><i style={{ background: c }} />{label}</button>}
          </For>
        </div>
      </section>

      <section class="code">
        <div class="codehead"><h2>Código para o seu Solid</h2><button type="button" class="chip" onClick={copy}>{copied() || 'Copiar'}</button></div>
        <pre id="code">{code()}</pre>
      </section>
    </main>
  )
}
