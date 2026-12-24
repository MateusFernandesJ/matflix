import { onCleanup, onMount } from "solid-js";

type Props = {
  class?: string;
  label?: string;
};

/**
 * Indicador de carregamento do player: animação Lottie do Snowflake.lottie.
 * O renderer é carregado sob demanda, só quando o loader aparece na tela.
 */
export function SnowflakeLoader(props: Props) {
  let host!: HTMLDivElement;

  onMount(() => {
    let cancelled = false;
    let destroy: (() => void) | null = null;

    void (async () => {
      const { default: lottie } = await import("lottie-web/build/player/lottie_light");
      if (cancelled) return;
      const animation = lottie.loadAnimation({
        container: host,
        renderer: "svg",
        loop: true,
        autoplay: true,
        path: "/snowflake-loader.json",
        rendererSettings: { preserveAspectRatio: "xMidYMid meet" },
      });
      destroy = () => animation.destroy();
    })();

    onCleanup(() => {
      cancelled = true;
      destroy?.();
    });
  });

  return (
    <div
      ref={host}
      class={`snowflake-loader${props.class ? ` ${props.class}` : ""}`}
      role="status"
      aria-label={props.label ?? "Carregando"}
    />
  );
}
