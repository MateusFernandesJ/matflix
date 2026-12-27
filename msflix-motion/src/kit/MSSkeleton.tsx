import './motion.css'

/** Capas "fantasma" para o catálogo enquanto os dados chegam. */
export function MSSkeleton(props: { count?: number }) {
  return (
    <div class="msk" role="status" aria-label="Carregando catálogo">
      {Array.from({ length: props.count ?? 6 }, () => (
        <div class="msk-card">
          <div class="msk-poster" />
          <div class="msk-line" />
        </div>
      ))}
    </div>
  )
}
