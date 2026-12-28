import "./mobile.css";

export function TabBar(props: { active: "home" | "search" | "mylist" | null; onHome: () => void; onSearch: () => void; onMine: () => void }) {
  const tab = (id: "home" | "search" | "mylist", label: string, path: string, go: () => void) => (
    <button type="button" class="m-tab" aria-current={props.active === id ? "page" : undefined} onClick={go}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
      {label}
    </button>
  );
  return (
    <nav class="m-tabs" aria-label="Navegação">
      {tab("home", "Início", "M4 11l8-7 8 7v9H4zM9 16h6", () => props.onHome())}
      {tab("search", "Buscar", "M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM15.5 15.5L21 21", () => props.onSearch())}
      {tab("mylist", "Minha MSFLIX", "M5 4h14v16H5zM9 10h.01M15 10h.01M8.5 14q3.500 3 7 0", () => props.onMine())}
    </nav>
  );
}

export const Top10 = () => (
  <span class="m-top10" aria-label="Top 10">TOP<b>10</b></span>
);
