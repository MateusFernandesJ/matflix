// Neve de Natal (biblioteca jschristmas). Carregada sob demanda, só quando há movimento permitido.
const SNOW_OPTIONS = {
  maxSnowflakes: 180,
  particlesPerThousandPixels: 0.12,
  fallSpeed: 1.15,
};

export async function startSnow(): Promise<void> {
  if (typeof window === "undefined") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // A lib injeta um <style> global que altera html/body (width: 100vw, overflow-x: hidden).
  // Usamos apenas os estilos escopados de .snow-container/.snowflake definidos em styles.css.
  const { default: JSChristmas } = await import("jschristmas");
  const stylesBefore = new Set(document.head.querySelectorAll("style"));
  try {
    new JSChristmas().snowStorm(SNOW_OPTIONS);
  } catch {
    return;
  }
  // Remove só o <style> que a lib acabou de injetar (o CSS do build também cita .snow-container).
  for (const style of Array.from(document.head.querySelectorAll("style"))) {
    if (!stylesBefore.has(style) && style.textContent?.includes(".snow-container")) style.remove();
  }
}
