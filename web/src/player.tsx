import { createEffect, createSignal, onCleanup } from "solid-js";
import type { Stream } from "./api";
import { streamUrl, type Settings } from "./api";

type Props = { settings: Settings; stream: Stream; onClose: () => void };

const resumeKey = (stream: Stream) => `fenix-sps:resume:${stream.file_name}`;
const format = (seconds: number) => {
  if (!Number.isFinite(seconds)) return "0:00";
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
};

export function Player(props: Props) {
  let video!: HTMLVideoElement;
  const [playing, setPlaying] = createSignal(false);
  const [current, setCurrent] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  const [buffered, setBuffered] = createSignal(0);
  const [volume, setVolume] = createSignal(1);
  const [message, setMessage] = createSignal("");
  const [showControls, setShowControls] = createSignal(true);
  let retries = 0;

  const updateBuffer = () => {
    if (!video.buffered.length || !video.duration) return;
    setBuffered((video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
  };
  const save = () => sessionStorage.setItem(resumeKey(props.stream), String(video.currentTime));
  const retry = () => {
    const position = video.currentTime;
    retries += 1;
    setMessage(`Conexão interrompida. Tentativa ${retries}/3.`);
    video.load();
    const resume = () => { video.currentTime = position; video.play().catch(() => undefined); video.removeEventListener("loadedmetadata", resume); };
    video.addEventListener("loadedmetadata", resume);
  };
  const toggle = () => (video.paused ? video.play().catch(() => setMessage("O navegador bloqueou reprodução automática.")) : video.pause());

  createEffect(() => {
    const source = streamUrl(props.settings, props.stream);
    video.src = source;
    video.load();
  });
  onCleanup(() => { save(); video.pause(); video.removeAttribute("src"); video.load(); });

  const handleShellClick = (event: MouseEvent) => {
    if ((event.target as HTMLElement).closest(".video-shell__toggle")) return;
    setShowControls((prev) => !prev);
  };

  return <section class={`player${showControls() ? "" : " player--controls-hidden"}`} aria-label="Player de vídeo">
    <div class="player__head"><div><p>Reproduzindo</p><h2>{props.stream.title}</h2></div><button type="button" class="button button--quiet" onClick={props.onClose}>Fechar</button></div>
    <div class="video-shell" onClick={handleShellClick}>
      <video ref={video} controls preload="metadata" playsinline onPlay={() => setPlaying(true)} onPause={() => { setPlaying(false); save(); }} onTimeUpdate={() => setCurrent(video.currentTime)} onLoadedMetadata={() => { setDuration(video.duration); const saved = Number(sessionStorage.getItem(resumeKey(props.stream))); if (saved > 0 && saved < video.duration - 10) { video.currentTime = saved; setMessage(`Retomado em ${format(saved)}.`); } }} onProgress={updateBuffer} onError={() => retries < 3 ? retry() : setMessage("Falha de rede persistente. Use Tentar novamente.")} />
      <button type="button" class="video-shell__toggle" onClick={toggle}>{playing() ? "Pausar" : "Reproduzir"}</button>
    </div>
    <div class="timeline"><div class="timeline__buffer" style={{ width: `${buffered()}%` }} /><input aria-label="Buscar no vídeo" type="range" min="0" max={duration() || 1} value={current()} onInput={(event) => { video.currentTime = Number(event.currentTarget.value); setCurrent(video.currentTime); }} /></div>
    <div class="player__controls"><button type="button" class="button button--primary" onClick={toggle}>{playing() ? "Pausar" : "Reproduzir"}</button><span>{format(current())} / {format(duration())}</span><label>Volume<input aria-label="Volume" type="range" min="0" max="1" step="0.05" value={volume()} onInput={(event) => { const value = Number(event.currentTarget.value); video.volume = value; setVolume(value); }} /></label><button type="button" class="button button--quiet" onClick={retry}>Tentar novamente</button></div>
    <p class="status" role="status">{message() || "Qualidade original. Busca e retomada usam HTTP Range."}</p>
  </section>;
}
