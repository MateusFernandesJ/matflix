/** Ícones de traço usados nas telas de título da TV (grade de 24px). */
const icon = (paths: string, filled = false) => () => (
  <svg
    viewBox="0 0 24 24"
    class="tv-icon"
    fill={filled ? "currentColor" : "none"}
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d={paths} />
  </svg>
);

export const PlayIcon = icon("M7 5v14l11-7z", true);
export const BackArrowIcon = icon("M19 12H5M11 6l-6 6 6 6");
export const ChevronDownIcon = icon("M6 9l6 6 6-6");
export const EpisodesIcon = icon("M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01");
export const TrailerIcon = icon("M8 3h13v13H8zM3 8v13h13M12.5 7v5l4-2.5z");
export const PlusIcon = icon("M12 5v14M5 12h14");
export const CheckIcon = icon("M5 13l4 4L19 7");
export const ThumbUpIcon = icon("M7 11v10H3V11zM7 11l4-8a2.5 2.5 0 012.5 2.5V9h5.6a2 2 0 012 2.3l-1.3 8a2 2 0 01-2 1.7H7");
export const ThumbDownIcon = icon("M17 13V3h4v10zM17 13l-4 8a2.5 2.5 0 01-2.5-2.5V15H4.9a2 2 0 01-2-2.3l1.3-8a2 2 0 012-1.7H17");
export const HeartIcon = icon("M12 20s-8-4.8-8-11a4.5 4.5 0 018-2.8A4.5 4.5 0 0120 9c0 6.2-8 11-8 11z");
