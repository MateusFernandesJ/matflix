package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestThumbProxy(t *testing.T) {
	originalThumbURL := thumbURL
	defer func() { thumbURL = originalThumbURL }()

	imageServer := httptest.NewServer(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/jpeg")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("fake-jpeg-data"))
		}),
	)
	defer imageServer.Close()

	thumbURL = func(id string) string {
		return imageServer.URL + "/thumb/" + id
	}

	req := httptest.NewRequest(
		http.MethodGet,
		"/api/thumb?id=AIo0NFdc57Q",
		nil,
	)

	rec := httptest.NewRecorder()

	thumbHandler(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status esperado 200, recebido %d", rec.Code)
	}

	if rec.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatal("Content-Type incorreto")
	}

	if rec.Body.String() != "fake-jpeg-data" {
		t.Fatal("conteúdo da thumbnail incorreto")
	}

	if rec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("CORS não configurado")
	}
}

func TestStreamEndpoint(t *testing.T) {
	originalResolver := streamResolver
	defer func() { streamResolver = originalResolver }()

	// Limpa o cache para garantir que o resolver seja chamado.
	cacheMutex.Lock()
	cache = make(map[string]CacheItem)
	cacheMutex.Unlock()

	expectedID := "AIo0NFdc57Q"

	streamResolver = func(id string) (string, error) {
		if id != expectedID {
			t.Errorf("ID incorreto: %s", id)
		}

		return "https://example.com/video.mp4", nil
	}

	start := time.Now()

	req := httptest.NewRequest(
		http.MethodGet,
		"/api/stream?id="+expectedID,
		nil,
	)

	rec := httptest.NewRecorder()

	streamHandler(rec, req)

	elapsed := time.Since(start)

	if rec.Code != http.StatusOK {
		t.Fatalf("status esperado 200, recebido %d: %s",
			rec.Code, rec.Body.String())
	}

	var result struct {
		URL       string `json:"url"`
		LatencyMS int64  `json:"latency_ms"`
	}

	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}

	if result.URL != "https://example.com/video.mp4" {
		t.Fatalf("URL inesperada: %s", result.URL)
	}

	if elapsed >= 3*time.Second {
		t.Fatalf("teste demorou demais: %v", elapsed)
	}

	t.Logf("ID=%s tempo=%v", expectedID, elapsed)
}

func TestInvalidVideoID(t *testing.T) {
	req := httptest.NewRequest(
		http.MethodGet,
		"/api/stream?id=invalid",
		nil,
	)

	rec := httptest.NewRecorder()

	streamHandler(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("esperado 400, recebido %d", rec.Code)
	}
}
