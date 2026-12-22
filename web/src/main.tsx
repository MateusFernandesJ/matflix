import { render } from "solid-js/web";
import { App } from "./app";
import "./styles.css";

console.warn(
  "[SAMFLIX][PLAYER-DIAGNOSTIC] build=bb8dbdb player-fix=play-pause, voltar, cache; se esta mensagem apareceu, o bundle novo está carregado.",
);

render(() => <App />, document.getElementById("root")!);
