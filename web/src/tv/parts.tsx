import { Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { ageColor, ageTextColor } from "../cards";
import { fetchTitleExtras, fetchTmdbLogo, resolveCatalogTitle, type ApiKeys, type UnifiedTitle } from "../catalog";

export const titleKey = (item: UnifiedTitle) => `${item.mediaType}:${item.id}`;

export const sizedImage = (url: string | null | undefined, size: "w780" | "w1280") =>
  url?.replace(/\/t\/p\/w(?:342|500|780|1280)\//, `/t/p/${size}/`) ?? null;

/** O TMDB também entrega em PNG os logos enviados em SVG. */
const pngLogo = (url: string | null) => url?.replace(/\/t\/p\/original\/(.+)\.svg$/i, "/t/p/w500/$1.png") ?? null;

/** Logo do título em PNG; o nome em texto só aparece quando o catálogo não tem logo. */
export function TitleLogo(props: { item: UnifiedTitle; token: string; class: string }) {
  const [logo, setLogo] = createSignal<string | null | undefined>(undefined);
  let el!: HTMLSpanElement;
  const [near, setNear] = createSignal(false);

  onMount(() => {
    if (typeof IntersectionObserver === "undefined") return setNear(true);
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setNear(true);
      },
      { rootMargin: "400px" },
    );
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });

  createEffect(
    on([near, () => titleKey(props.item)], ([visible, key]) => {
      if (!visible) return;
      if (props.item.logoUrl) return setLogo(pngLogo(props.item.logoUrl));
      setLogo(undefined);
      void fetchTmdbLogo(props.item.mediaType, props.item.id, props.token).then((url) => {
        if (titleKey(props.item) === key) setLogo(pngLogo(url));
      });
    }),
  );

  return (
    <span ref={el} class={`tv-logo ${props.class}`}>
      <Show when={logo()}>{(src) => <img src={src()} alt={props.item.title} onError={() => setLogo(null)} />}</Show>
      <Show when={logo() === null}>
        <span class="tv-logo__text">{props.item.title}</span>
      </Show>
    </span>
  );
}

export type TitleMeta = { parts: string[]; rating: string; overview: string };

export const ratingLabel = (certification: string) => (/^\d+$/.test(certification) ? `${certification}+` : certification);

/** Selo de classificação indicativa, com o mesmo esquema de cores da web. */
export function RatingPill(props: { cert: string }) {
  return (
    <span
      class="tv-rating"
      classList={{ "tv-rating--dark": props.cert === "18" }}
      style={{ background: ageColor(props.cert), color: ageTextColor(props.cert) }}
    >
      {ratingLabel(props.cert)}
    </span>
  );
}

/** Gênero, ano, duração e classificação do título em foco (sem "Série"/"Filme"). */
export function createTitleMeta(item: () => UnifiedTitle | undefined, keys: () => ApiKeys) {
  const [meta, setMeta] = createSignal<TitleMeta>({ parts: [], rating: "", overview: "" });

  const describe = (title: UnifiedTitle, rating: string): TitleMeta => {
    const seasons = title.seasons.length;
    const length = seasons ? `${seasons} ${seasons === 1 ? "temporada" : "temporadas"}` : title.runtimeMinutes ? title.runtimeLabel : "";
    return {
      parts: [title.genres[0], title.year, length].filter((value): value is string => Boolean(value)),
      rating,
      overview: title.overview,
    };
  };

  createEffect(
    on(
      () => (item() ? titleKey(item()!) : ""),
      (key) => {
        const current = item();
        if (!current) return;
        setMeta(describe(current, ""));
        // Espera o foco parar para não consultar cada título por onde o controle passa.
        const timer = window.setTimeout(() => {
          const input = { id: current.id, mediaType: current.mediaType };
          void Promise.all([
            resolveCatalogTitle(input, keys(), { includeEpisodes: false, includeLogo: false }),
            fetchTitleExtras(input, keys().tmdbToken),
          ])
            .then(([full, extras]) => {
              if (item() && titleKey(item()!) === key) setMeta(describe(full ?? current, extras.certification));
            })
            .catch(() => undefined);
        }, 250);
        onCleanup(() => window.clearTimeout(timer));
      },
    ),
  );

  return meta;
}
