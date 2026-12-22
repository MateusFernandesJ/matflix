
package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	sharedUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

	streamCacheTTL = 2 * time.Hour
	jsCacheTTL     = 24 * time.Hour
)

type CacheItem struct {
	URL       string
	ExpiresAt time.Time
}

type jsCacheEntry struct {
	body      []byte
	header    http.Header
	expiresAt time.Time
}

type flight struct {
	done chan struct{}
	url  string
	err  error
}

// =====================================
// BASE.JS CACHE TRANSPORT
// =====================================

type jsCacheTransport struct {
	base    http.RoundTripper
	mu      sync.RWMutex
	entries map[string]jsCacheEntry
}

func (t *jsCacheTransport) RoundTrip(req *http.Request) (*http.Response, error) {

	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", sharedUserAgent)
	}

	urlStr := req.URL.String()

	if !strings.Contains(urlStr, "/base.js") {
		return t.base.RoundTrip(req)
	}

	// Verifica cache

	t.mu.RLock()
	entry, found := t.entries[urlStr]
	t.mu.RUnlock()

	if found && time.Now().Before(entry.expiresAt) {

		log.Printf("[JS CACHE HIT] base.js servido da RAM")

		return &http.Response{
			StatusCode:    http.StatusOK,
			Status:        "200 OK",
			Proto:         "HTTP/1.1",
			ProtoMajor:    1,
			ProtoMinor:    1,
			Header:        entry.header.Clone(),
			Body:          io.NopCloser(bytes.NewReader(entry.body)),
			ContentLength: int64(len(entry.body)),
			Request:       req,
		}, nil
	}

	// Busca original

	start := time.Now()

	resp, err := t.base.RoundTrip(req)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode != http.StatusOK {
		return resp, nil
	}

	bodyBytes, err := io.ReadAll(resp.Body)
	resp.Body.Close()

	if err != nil {
		return nil, err
	}

	// Salva na RAM

	t.mu.Lock()

	t.entries[urlStr] = jsCacheEntry{
		body:      bodyBytes,
		header:    resp.Header.Clone(),
		expiresAt: time.Now().Add(jsCacheTTL),
	}

	t.mu.Unlock()

	log.Printf(
		"[JS CACHE MISS] base.js salvo na RAM em %v (%d bytes)",
		time.Since(start),
		len(bodyBytes),
	)

	resp.Body = io.NopCloser(bytes.NewReader(bodyBytes))
	resp.ContentLength = int64(len(bodyBytes))

	return resp, nil
}

// =====================================
// GLOBAL VARIABLES
// =====================================

var (
	cache      = make(map[string]CacheItem)
	cacheMutex sync.RWMutex

	flightMutex sync.Mutex
	flights     = make(map[string]*flight)

	idRegex = regexp.MustCompile(`^[a-zA-Z0-9_-]{11}$`)

	baseTransport = &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   20,
		MaxConnsPerHost:       30,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 5 * time.Second,
		ForceAttemptHTTP2:     false,
	}

	cachedTransport = &jsCacheTransport{
		base:    baseTransport,
		entries: make(map[string]jsCacheEntry),
	}

	httpClient = &http.Client{
		Transport: baseTransport,
		Timeout:   15 * time.Second,
	}

	proxyClient = &http.Client{
		Transport: baseTransport,
		Timeout:   0,
	}

	streamResolver = resolveYouTubeStream

	thumbURL = func(id string) string {
		return "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg"
	}
)

// =====================================
// SAPISID HELPER
// =====================================

func extractSAPISID(cookies string) string {
	for _, part := range strings.Split(cookies, ";") {
		part = strings.TrimSpace(part)
		if strings.HasPrefix(part, "SAPISID=") {
			return strings.TrimPrefix(part, "SAPISID=")
		}
		if strings.HasPrefix(part, "__Secure-3PAPISID=") {
			return strings.TrimPrefix(part, "__Secure-3PAPISID=")
		}
	}
	return ""
}

// =====================================
// COOKIES HELPER
// =====================================

// getCookies retorna os cookies do YouTube.
// Prioridade: variável de ambiente YOUTUBE_COOKIES, depois arquivo cookie.txt na raiz.
func getCookies() string {

	if v := os.Getenv("YOUTUBE_COOKIES"); v != "" {
		return v
	}

	for _, name := range []string{"cookie.txt", "cookies.txt"} {
		data, err := os.ReadFile(name)
		if err == nil {
			if c := parseCookies(data); c != "" {
				return c
			}
		}
	}
	return ""
}

func parseCookies(data []byte) string {
	content := strings.TrimSpace(string(data))
	if content == "" {
		return ""
	}

	// Se já for um cabeçalho Cookie pronto (contém "=" e ";"), usa direto.
	if strings.Contains(content, "=") && strings.Contains(content, ";") && !strings.Contains(content, "\t") {
		return content
	}

	// Formato Netscape: domain flag path secure expiry name value
	var parts []string
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 7 {
			continue
		}
		name := fields[5]
		value := fields[6]
		parts = append(parts, name+"="+value)
	}

	return strings.Join(parts, "; ")
}

// =====================================
// YOUTUBE STREAM RESOLVER (ANDROID_VR INNERTUBE)
// =====================================

const (
	innertubeEndpoint       = "https://www.youtube.com/youtubei/v1/player"
	innertubeClientVersion  = "1.60.19"
	innertubeUserAgent      = "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US) gzip"
)

type innertubeAdaptiveFormat struct {
	Itag     int    `json:"itag"`
	URL      string `json:"url"`
	MimeType string `json:"mimeType"`
}

type innertubeStreamingData struct {
	AdaptiveFormats []innertubeAdaptiveFormat `json:"adaptiveFormats"`
	Formats         []innertubeAdaptiveFormat `json:"formats"`
}

type innertubePlayability struct {
	Status string `json:"status"`
	Reason string `json:"reason"`
}

type innertubeResponse struct {
	PlayabilityStatus innertubePlayability    `json:"playabilityStatus"`
	StreamingData     innertubeStreamingData  `json:"streamingData"`
}

// visitorData cache (scraped from YouTube homepage) to reduce bot detection.
var (
	visitorDataMu   sync.Mutex
	visitorDataVal  string
	visitorDataTime time.Time
)

func getVisitorData() string {
	visitorDataMu.Lock()
	defer visitorDataMu.Unlock()
	if visitorDataVal != "" && time.Since(visitorDataTime) < time.Hour {
		return visitorDataVal
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://www.youtube.com", nil)
	if err != nil {
		return visitorDataVal
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
	resp, err := httpClient.Do(req)
	if err != nil {
		return visitorDataVal
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	re := regexp.MustCompile(`"visitorData":"([^"]+)"`)
	if m := re.FindSubmatch(data); len(m) == 2 {
		visitorDataVal = string(m[1])
		visitorDataTime = time.Now()
	}
	return visitorDataVal
}

func resolveInnertube(videoID string) (string, error) {

	start := time.Now()

	log.Printf("[EXTRACT] Iniciando ID=%s", videoID)

	vd := getVisitorData()

	clientCtx := map[string]interface{}{
		"clientName":       "ANDROID_VR",
		"clientVersion":    innertubeClientVersion,
		"deviceMake":       "Oculus",
		"deviceModel":      "Quest 3",
		"androidSdkVersion": 32,
		"userAgent":        innertubeUserAgent,
		"hl":               "en",
		"gl":               "US",
		"timeZone":         "UTC",
		"utcOffsetMinutes": 0,
	}
	if vd != "" {
		clientCtx["visitorData"] = vd
	}

	body := map[string]interface{}{
		"context": map[string]interface{}{
			"client": clientCtx,
		},
		"videoId":        videoID,
		"contentCheckOk": true,
		"racyCheckOk":    true,
	}

	b, err := json.Marshal(body)
	if err != nil {
		return "", err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, innertubeEndpoint, bytes.NewReader(b))
	if err != nil {
		return "", err
	}

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", innertubeUserAgent)
	req.Header.Set("X-YouTube-Client-Name", "28")
	req.Header.Set("X-YouTube-Client-Version", innertubeClientVersion)
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	req.Header.Set("X-Origin", "https://www.youtube.com")
	req.Header.Set("Origin", "https://www.youtube.com")

	if cookies := getCookies(); cookies != "" {
		req.Header.Set("Cookie", cookies)

		// SAPISIDHASH: autenticação via cookie SAPISID (sessão logada).
		if sapisid := extractSAPISID(cookies); sapisid != "" {
			ts := time.Now().Unix()
			h := sha1.Sum([]byte(fmt.Sprintf("%d %s https://www.youtube.com", ts, sapisid)))
			req.Header.Set("Authorization", fmt.Sprintf("SAPISIDHASH %d_%x", ts, h))
		}
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("innertube: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("innertube HTTP %d", resp.StatusCode)
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}

	var r innertubeResponse
	if err := json.Unmarshal(data, &r); err != nil {
		return "", fmt.Errorf("innertube parse: %w", err)
	}

	if r.PlayabilityStatus.Status != "" && r.PlayabilityStatus.Status != "OK" {
		return "", fmt.Errorf("innertube: %s", r.PlayabilityStatus.Reason)
	}

	formats := r.StreamingData.AdaptiveFormats
	if len(formats) == 0 {
		formats = r.StreamingData.Formats
	}

	if len(formats) == 0 {
		return "", fmt.Errorf("nenhum formato disponível")
	}

	// Coleta apenas formatos com URL direta e mime video/*.
	var direct []innertubeAdaptiveFormat
	for _, f := range formats {
		if f.URL == "" {
			continue
		}
		if strings.HasPrefix(strings.ToLower(f.MimeType), "video/") {
			direct = append(direct, f)
		}
	}
	if len(direct) == 0 {
		for _, f := range formats {
			if f.URL != "" {
				direct = append(direct, f)
			}
		}
	}
	if len(direct) == 0 {
		return "", fmt.Errorf("nenhum URL direto disponível")
	}

	pref := []int{134, 133, 160, 18}
	for _, wanted := range pref {
		for _, f := range direct {
			if f.Itag == wanted {
				log.Printf("[STREAM URL] ID=%s itag=%d tempo=%v", videoID, f.Itag, time.Since(start))
				log.Printf("[EXTRACT TOTAL] ID=%s tempo=%v", videoID, time.Since(start))
				return f.URL, nil
			}
		}
	}

	f := direct[0]
	log.Printf("[STREAM URL] ID=%s itag=%d tempo=%v", videoID, f.Itag, time.Since(start))
	log.Printf("[EXTRACT TOTAL] ID=%s tempo=%v", videoID, time.Since(start))
	return f.URL, nil
}

// =====================================
// YOUTUBE STREAM RESOLVER (ORCHESTRATOR)
// =====================================

// ytdlpDisabled reports whether the yt-dlp fallback is disabled by env.
func ytdlpDisabled() bool {
	for _, key := range []string{"DISABLE_YTDLP", "YTDLP_DISABLED"} {
		v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
		if v == "1" || v == "true" || v == "yes" || v == "on" {
			return true
		}
	}
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("YTDLP_ENABLED"))); v != "" {
		if v == "0" || v == "false" || v == "no" || v == "off" {
			return true
		}
	}
	return false
}

// Serializes yt-dlp invocations to avoid OOM / CPU spikes on small VPS.
var ytdlpSem = make(chan struct{}, 1)

// resolveYouTubeStream tenta extração rápida via Innertube (ANDROID_VR).
// Se falhar (ex.: bot detection/IP sinalizado), cai para yt-dlp,
// que usa po_token/visitor_data e costuma contornar o bloqueio.
// Defina DISABLE_YTDLP=true (ou YTDLP_ENABLED=false) para desativar o yt-dlp.
func resolveYouTubeStream(videoID string) (string, error) {

	// 1) Caminho rápido (Innertube ANDROID_VR).
	url, err := resolveInnertube(videoID)
	if err == nil {
		return url, nil
	}

	if ytdlpDisabled() {
		log.Printf("[FALLBACK] yt-dlp desativado; retornando erro Innertube para ID=%s", videoID)
		return "", err
	}

	log.Printf("[FALLBACK] Innertube falhou (%v); tentando yt-dlp para ID=%s", err, videoID)

	// 2) Fallback robusto via yt-dlp (serializado).
	ytdlpSem <- struct{}{}
	defer func() { <-ytdlpSem }()

	return resolveYtDlp(videoID)
}

// resolveYtDlp usa o binário yt-dlp (se disponível) para obter URL direta.
func resolveYtDlp(videoID string) (string, error) {

	start := time.Now()

	ytdlp, err := exec.LookPath("yt-dlp")
	if err != nil {
		return "", fmt.Errorf("yt-dlp não encontrado: %w", err)
	}

	// Cookies (Netscape) se existirem.
	cookiePath := ""
	for _, p := range []string{"cookies.txt", "cookie.txt"} {
		if _, err := os.Stat(p); err == nil {
			cookiePath = p
			break
		}
	}
	if v := os.Getenv("YOUTUBE_COOKIES_FILE"); v != "" {
		if _, err := os.Stat(v); err == nil {
			cookiePath = v
		}
	}

	proxyArg := ""
	if p := os.Getenv("YT_PROXY"); p != "" {
		proxyArg = p
	} else if p := os.Getenv("HTTPS_PROXY"); p != "" {
		proxyArg = p
	} else if p := os.Getenv("HTTP_PROXY"); p != "" {
		proxyArg = p
	}

	// Estratégias: sem cookies (formato 18 disponível) primeiro;
	// com cookies (vídeos com restrição de idade) depois.
	strategies := []struct {
		cookies bool
		format  string
	}{
		{cookies: false, format: "18"},
	}
	if cookiePath != "" {
		strategies = append(strategies, struct {
			cookies bool
			format  string
		}{cookies: true, format: "18"})
	}
	strategies = append(strategies, struct {
		cookies bool
		format  string
	}{cookies: false, format: "best[ext=mp4]"})

	var lastErr error
	for _, s := range strategies {

		args := []string{
			"-g",
			"--no-warnings",
			"--no-playlist",
			"--retries", "1",
			"--socket-timeout", "30",
			"--no-check-certificate",
			"-f", s.format,
		}

		if s.cookies && cookiePath != "" {
			args = append(args, "--cookies", cookiePath)
		}
		if proxyArg != "" {
			args = append(args, "--proxy", proxyArg)
		}
		args = append(args, "https://www.youtube.com/watch?v="+videoID)

		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		cmd := exec.CommandContext(ctx, ytdlp, args...)
		out, err := cmd.Output()
		cancel()

		if err != nil {
			stderr := ""
			if ee, ok := err.(*exec.ExitError); ok {
				stderr = string(ee.Stderr)
			}
			lastErr = fmt.Errorf("yt-dlp: %w %s", err, strings.TrimSpace(stderr))
			log.Printf("[YT-DLP] tentativa cookies=%v format=%s falhou: %v", s.cookies, s.format, lastErr)
			continue
		}

		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if len(lines) == 0 || strings.TrimSpace(lines[0]) == "" {
			lastErr = fmt.Errorf("yt-dlp: nenhum URL retornado")
			continue
		}

		u := strings.TrimSpace(lines[0])
		log.Printf("[YT-DLP] ID=%s tempo=%v", videoID, time.Since(start))
		log.Printf("[EXTRACT TOTAL] ID=%s tempo=%v", videoID, time.Since(start))
		return u, nil
	}

	if lastErr == nil {
		lastErr = fmt.Errorf("yt-dlp: nenhuma estratégia funcionou")
	}
	return "", lastErr
}

// =====================================
// FAST STREAM URL + SINGLEFLIGHT
// =====================================

func getFastStreamURL(videoID string) (string, error) {

	start := time.Now()

	// Verifica cache

	cacheMutex.RLock()

	item, found := cache[videoID]

	cacheMutex.RUnlock()

	if found && time.Now().Before(item.ExpiresAt) {

		log.Printf(
			"[CACHE HIT] ID=%s tempo=%v",
			videoID,
			time.Since(start),
		)

		return item.URL, nil
	}

	// Verifica extração em andamento

	flightMutex.Lock()

	if current, exists := flights[videoID]; exists {

		flightMutex.Unlock()

		<-current.done

		return current.url, current.err
	}

	// Cria nova extração

	current := &flight{
		done: make(chan struct{}),
	}

	flights[videoID] = current

	flightMutex.Unlock()

	// Executa extração

	url, err := streamResolver(videoID)

	// Salva no cache

	if err == nil {

		cacheMutex.Lock()

		cache[videoID] = CacheItem{
			URL:       url,
			ExpiresAt: time.Now().Add(streamCacheTTL),
		}

		cacheMutex.Unlock()
	}

	// Libera requisições que aguardavam

	flightMutex.Lock()

	current.url = url
	current.err = err

	close(current.done)

	delete(flights, videoID)

	flightMutex.Unlock()

	log.Printf(
		"[REQUEST TOTAL] ID=%s tempo=%v erro=%v",
		videoID,
		time.Since(start),
		err,
	)

	return url, err
}

// =====================================
// CORS
// =====================================

func cors(w http.ResponseWriter, r *http.Request) bool {

	w.Header().Set("Access-Control-Allow-Origin", "*")

	w.Header().Set(
		"Access-Control-Allow-Methods",
		"GET, OPTIONS",
	)

	w.Header().Set(
		"Access-Control-Allow-Headers",
		"Content-Type, Range",
	)

	w.Header().Set(
		"Access-Control-Expose-Headers",
		"Content-Length, Content-Range, Accept-Ranges",
	)

	if r.Method == http.MethodOptions {

		w.WriteHeader(http.StatusNoContent)

		return true
	}

	if r.Method != http.MethodGet {

		http.Error(
			w,
			"Method not allowed",
			http.StatusMethodNotAllowed,
		)

		return true
	}

	return false
}

// =====================================
// JSON RESPONSE
// =====================================

func jsonResponse(
	w http.ResponseWriter,
	status int,
	data interface{},
) {

	w.Header().Set("Content-Type", "application/json")

	w.WriteHeader(status)

	_ = json.NewEncoder(w).Encode(data)
}

// =====================================
// STREAM HANDLER
// =====================================

func streamHandler(w http.ResponseWriter, r *http.Request) {

	if cors(w, r) {
		return
	}

	videoID := r.URL.Query().Get("id")

	if !idRegex.MatchString(videoID) {

		jsonResponse(
			w,
			http.StatusBadRequest,
			map[string]string{
				"error": "ID invalido",
			},
		)

		return
	}

	start := time.Now()

	url, err := getFastStreamURL(videoID)

	if err != nil {

		log.Printf(
			"[STREAM ERROR] ID=%s erro=%v",
			videoID,
			err,
		)

		jsonResponse(
			w,
			http.StatusBadGateway,
			map[string]string{
				"error": err.Error(),
			},
		)

		return
	}

	jsonResponse(
		w,
		http.StatusOK,
		map[string]interface{}{
			"url":        url,
			"latency_ms": time.Since(start).Milliseconds(),
		},
	)
}

// =====================================
// VIDEO PROXY
// =====================================

func videoProxyHandler(w http.ResponseWriter, r *http.Request) {

	// Allow metrics collection on a path that is already exposed via the tunnel.
	if r.URL.Query().Get("metrics") == "1" {
		metricsHandler(w, r)
		return
	}

	if cors(w, r) {
		return
	}

	videoID := r.URL.Query().Get("id")

	if !idRegex.MatchString(videoID) {

		http.Error(
			w,
			"ID invalido",
			http.StatusBadRequest,
		)

		return
	}

	// Resolve URL do vídeo

	streamURL, err := getFastStreamURL(videoID)

	if err != nil {

		log.Printf(
			"[PROXY EXTRACT ERROR] ID=%s erro=%v",
			videoID,
			err,
		)

		http.Error(
			w,
			err.Error(),
			http.StatusBadGateway,
		)

		return
	}

	// Cria requisição upstream

	req, err := http.NewRequestWithContext(
		r.Context(),
		http.MethodGet,
		streamURL,
		nil,
	)

	if err != nil {

		http.Error(
			w,
			err.Error(),
			http.StatusInternalServerError,
		)

		return
	}

	// Encaminha Range

	if rangeHeader := r.Header.Get("Range"); rangeHeader != "" {

		req.Header.Set("Range", rangeHeader)
	}

	req.Header.Set("User-Agent", innertubeUserAgent)
	req.Header.Set("Referer", "https://www.youtube.com/")
	req.Header.Set("Origin", "https://www.youtube.com")

	if cookies := getCookies(); cookies != "" {
		req.Header.Set("Cookie", cookies)
	}

	// Executa requisição

	resp, err := proxyClient.Do(req)

	if err != nil {

		log.Printf(
			"[PROXY FETCH ERROR] ID=%s erro=%v",
			videoID,
			err,
		)

		http.Error(
			w,
			"Falha ao conectar no stream",
			http.StatusBadGateway,
		)

		return
	}

	defer resp.Body.Close()

	log.Printf(
		"[PROXY STREAM] ID=%s status=%d range=%q content-type=%s",
		videoID,
		resp.StatusCode,
		r.Header.Get("Range"),
		resp.Header.Get("Content-Type"),
	)

	// Encaminha headers importantes

	for _, h := range []string{
		"Content-Type",
		"Content-Length",
		"Content-Range",
		"Accept-Ranges",
		"Last-Modified",
		"ETag",
	} {

		if val := resp.Header.Get(h); val != "" {
			w.Header().Set(h, val)
		}
	}

	// Encaminha status HTTP

	w.WriteHeader(resp.StatusCode)

	// Transfere dados sem carregar o vídeo inteiro na RAM

	_, err = io.Copy(w, resp.Body)

	if err != nil {

		log.Printf(
			"[PROXY COPY ERROR] ID=%s erro=%v",
			videoID,
			err,
		)
	}
}

// =====================================
// THUMBNAIL HANDLER
// =====================================

func thumbHandler(w http.ResponseWriter, r *http.Request) {

	if cors(w, r) {
		return
	}

	videoID := r.URL.Query().Get("id")

	if !idRegex.MatchString(videoID) {

		http.Error(
			w,
			"ID invalido",
			http.StatusBadRequest,
		)

		return
	}

	start := time.Now()

	resp, err := httpClient.Get(thumbURL(videoID))

	if err != nil {

		http.Error(
			w,
			"Erro ao buscar thumbnail",
			http.StatusBadGateway,
		)

		return
	}

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {

		http.Error(
			w,
			"Thumbnail indisponivel",
			http.StatusBadGateway,
		)

		return
	}

	w.Header().Set("Content-Type", "image/jpeg")

	w.Header().Set(
		"Cache-Control",
		"public, max-age=86400",
	)

	w.WriteHeader(http.StatusOK)

	_, err = io.Copy(w, resp.Body)

	if err != nil {

		log.Printf(
			"[THUMB COPY ERROR] ID=%s erro=%v",
			videoID,
			err,
		)

		return
	}

	log.Printf(
		"[THUMB] ID=%s tempo=%v",
		videoID,
		time.Since(start),
	)
}

// =====================================
// PREFETCH HANDLER
// =====================================

func prefetchHandler(w http.ResponseWriter, r *http.Request) {

	if cors(w, r) {
		return
	}

	idsParam := r.URL.Query().Get("ids")

	if idsParam == "" {

		jsonResponse(
			w,
			http.StatusBadRequest,
			map[string]string{
				"error": "IDs ausentes",
			},
		)

		return
	}

	ids := strings.Split(idsParam, ",")

	if len(ids) > 50 {

		jsonResponse(
			w,
			http.StatusBadRequest,
			map[string]string{
				"error": "Limite de 50 IDs",
			},
		)

		return
	}

	// Valida IDs e remove duplicados

	var validIDs []string

	seen := make(map[string]bool)

	for _, id := range ids {

		id = strings.TrimSpace(id)

		if !idRegex.MatchString(id) {
			continue
		}

		if seen[id] {
			continue
		}

		seen[id] = true

		validIDs = append(validIDs, id)
	}

	// Prefetch em segundo plano

	go func() {

		var wg sync.WaitGroup

		sem := make(chan struct{}, 10)

		for _, id := range validIDs {

			wg.Add(1)

			go func(videoID string) {

				defer wg.Done()

				sem <- struct{}{}

				defer func() {
					<-sem
				}()

				if _, err := getFastStreamURL(videoID); err != nil {

					log.Printf(
						"[PREFETCH ERROR] ID=%s erro=%v",
						videoID,
						err,
					)

					return
				}

				log.Printf(
					"[PREFETCH OK] ID=%s",
					videoID,
				)

			}(id)
		}

		wg.Wait()

		log.Printf(
			"[PREFETCH COMPLETE] %d vídeos",
			len(validIDs),
		)
	}()

	jsonResponse(
		w,
		http.StatusAccepted,
		map[string]interface{}{
			"status": "prefetch_started",
			"count":  len(validIDs),
		},
	)
}

// =====================================
// VPS METRICS
// =====================================

type metricsMemory struct {
	TotalBytes     uint64 `json:"total_bytes"`
	UsedBytes      uint64 `json:"used_bytes"`
	AvailableBytes uint64 `json:"available_bytes"`
}

type metricsSwap struct {
	TotalBytes uint64 `json:"total_bytes"`
	UsedBytes  uint64 `json:"used_bytes"`
}

type metricsDisk struct {
	Mount      string `json:"mount"`
	TotalBytes uint64 `json:"total_bytes"`
	UsedBytes  uint64 `json:"used_bytes"`
}

type metricsService struct {
	Name        string `json:"name"`
	Active      bool   `json:"active"`
	MemoryBytes uint64 `json:"memory_bytes"`
}

type metricsTmp struct {
	Path      string `json:"path"`
	UsedBytes uint64 `json:"used_bytes"`
}

type metricsPayload struct {
	Host          string           `json:"host"`
	UptimeSeconds float64          `json:"uptime_seconds"`
	CpuLoad1m     float64          `json:"cpu_load_1m"`
	Memory        metricsMemory    `json:"memory"`
	Swap          metricsSwap      `json:"swap"`
	Disk          []metricsDisk    `json:"disk"`
	Services      []metricsService `json:"services"`
	Tmp           metricsTmp       `json:"tmp"`
}

func readProcMeminfo() (metricsMemory, metricsSwap) {
	var mem metricsMemory
	var swap metricsSwap
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return mem, swap
	}
	var swapFree uint64
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		val, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		bytesVal := val * 1024
		switch fields[0] {
		case "MemTotal:":
			mem.TotalBytes = bytesVal
		case "MemAvailable:":
			mem.AvailableBytes = bytesVal
		case "SwapTotal:":
			swap.TotalBytes = bytesVal
		case "SwapFree:":
			swapFree = bytesVal
		}
	}
	if mem.TotalBytes >= mem.AvailableBytes {
		mem.UsedBytes = mem.TotalBytes - mem.AvailableBytes
	}
	if swap.TotalBytes >= swapFree {
		swap.UsedBytes = swap.TotalBytes - swapFree
	}
	return mem, swap
}

func readProcUptime() float64 {
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0
	}
	val, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0
	}
	return val
}

func readProcLoad1m() float64 {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0
	}
	val, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0
	}
	return val
}

func readDiskStat(mount string) metricsDisk {
	var st syscall.Statfs_t
	if err := syscall.Statfs(mount, &st); err != nil {
		return metricsDisk{Mount: mount}
	}
	total := st.Blocks * uint64(st.Bsize)
	free := st.Bfree * uint64(st.Bsize)
	var used uint64
	if total >= free {
		used = total - free
	}
	return metricsDisk{Mount: mount, TotalBytes: total, UsedBytes: used}
}

func dirSizeBytes(path string) uint64 {
	var total uint64
	_ = filepath.WalkDir(path, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil && info.Size() > 0 {
			total += uint64(info.Size())
		}
		return nil
	})
	return total
}

func queryService(name string, userUnit bool) metricsService {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	args := []string{"show", name, "--property=ActiveState,MemoryCurrent", "--value"}
	if userUnit {
		args = append([]string{"--user"}, args...)
	}
	out, err := exec.CommandContext(ctx, "systemctl", args...).Output()
	if err != nil {
		return metricsService{Name: name, Active: false, MemoryBytes: 0}
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	active := len(lines) > 0 && strings.TrimSpace(lines[0]) == "active"
	var mem uint64
	if len(lines) > 1 {
		if parsed, err := strconv.ParseUint(strings.TrimSpace(lines[1]), 10, 64); err == nil {
			mem = parsed
		}
	}
	return metricsService{Name: name, Active: active, MemoryBytes: mem}
}

func metricsAuthorized(r *http.Request) bool {
	expected := strings.TrimSpace(os.Getenv("METRICS_KEY"))
	if expected == "" {
		expected = strings.TrimSpace(os.Getenv("FENIX_API_KEY"))
	}
	if expected == "" {
		return false
	}
	provided := strings.TrimSpace(r.Header.Get("X-Metrics-Key"))
	if provided == "" {
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		if strings.HasPrefix(strings.ToLower(auth), "bearer ") {
			provided = strings.TrimSpace(auth[7:])
		}
	}
	if len(provided) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

func metricsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, `{"error":"Método não permitido."}`, http.StatusMethodNotAllowed)
		return
	}
	if strings.TrimSpace(os.Getenv("METRICS_KEY")) == "" && strings.TrimSpace(os.Getenv("FENIX_API_KEY")) == "" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"METRICS_KEY não configurada."}`))
		return
	}
	if !metricsAuthorized(r) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"Não autorizado."}`))
		return
	}
	host, err := os.Hostname()
	if err != nil || host == "" {
		host = "kora"
	}
	mem, swap := readProcMeminfo()
	tmpPath := os.Getenv("TMPDIR")
	if tmpPath == "" {
		tmpPath = "/var/lib/trailer-api/tmp"
	}
	payload := metricsPayload{
		Host:          host,
		UptimeSeconds: readProcUptime(),
		CpuLoad1m:     readProcLoad1m(),
		Memory:        mem,
		Swap:          swap,
		Disk:          []metricsDisk{readDiskStat("/")},
		Services: []metricsService{
			queryService("trailer-api.service", false),
			queryService("fenixplayer.service", false),
			queryService("ytproxy.service", true),
			queryService("kora-tunnel.service", true),
		},
		Tmp: metricsTmp{
			Path:      tmpPath,
			UsedBytes: dirSizeBytes(tmpPath),
		},
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(payload)
}

// =====================================
// MAIN
// =====================================

func main() {

	// Rotas

	mux := http.NewServeMux()

	mux.HandleFunc("/api/stream", streamHandler)

	mux.HandleFunc("/api/video", videoProxyHandler)

	mux.HandleFunc("/api/thumb", thumbHandler)

	mux.HandleFunc("/api/prefetch", prefetchHandler)

	mux.HandleFunc("/api/metrics", metricsHandler)

	// HTTP Server

	addr := os.Getenv("TMDB_BIND")
	if addr == "" {
		addr = ":8080"
	}
	server := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Println("====================================")
	log.Println("  GO VIDEO API + PROXY STREAM")
	log.Println("  http://localhost:8080 -> " + addr)
	log.Println("====================================")

	log.Fatal(server.ListenAndServe())
}

