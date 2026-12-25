# Resumo dos Testes do Cloudflare Worker (web/worker/worker.test.mjs)

## Visão Geral
Arquivo de testes automatizados para o worker SAMFLIX rodando no Cloudflare Workers. Execução via `node --test web/worker/worker.test.mjs`.

## Estrutura dos Testes

### 1. Senhas (PBKDF2)
- **Hash e verificação**: Valida formato `pbkdf2$12000$salt$hash`, verifica senha correta/incorreta, rejeita hashes inválidos
- **Sal aleatório**: Garante que hashes idênticos gerem outputs diferentes

### 2. Autenticação e Sessão
- **Credenciais inválidas**: Retorna 401 sem criar cookie/sessão
- **Campos obrigatórios**: Exige username e password (400 se ausentes)
- **Login bem-sucedido**: Cria cookie `HttpOnly/Secure/SameSite=Lax`, `Max-Age=2592000` (30 dias), sessão no KV
- **Sem "lembrar de mim"**: Sessão dura 12 horas (`Max-Age=43200`)
- **`/api/auth/me`**: Exige cookie válido (401 sem/401 inválido/200 válido)
- **Logout**: Apaga sessão no KV e limpa cookie (`Max-Age=0`)
- **Rate limiting**: Bloqueia após 8 falhas (429, `retry-after: 600`)
- **Parse de cookies**: Valida parsing correto com encoding

### 3. Proteção de Rotas e Cabeçalhos
- **Rotas de API protegidas**: `/api/tmdb/*`, `/api/fanart/*`, `/api/omdb*`, `/api/tvmaze/*`, `/api/video*`, `/api/fenix/*` exigem sessão (401)
- **Headers de segurança**: `x-content-type-options: nosniff`, `x-frame-options: DENY`, `referrer-policy: no-referrer`, `strict-transport-security`, sem CORS
- **Métodos não permitidos**: Retorna 405 com header `Allow`

### 4. Proxies Autenticados
- **TMDB**: Injeta `api_key` do servidor, remove `api_key` do cliente, valida rotas permitidas; suporte a JWT no header `Authorization: Bearer`
- **Fanart/OMDb/TVMaze**: Usam chaves do servidor, validam parâmetros obrigatórios
- **API Fenix**: Injeta `Bearer` token, repassa header `Range`, não expõe chave no response; valida path traversal (`..`)
- **Trailer**: Proxy autenticado com Range, valida ID do vídeo (rejeita IDs curtos/maliciosos)
- **Chave ausente**: Retorna 503 se segredo não configurado
- **Falha upstream**: Retorna 502 sem vazar segredos no body

### 5. Admin Dashboard API
- **Acesso restrito**: Rotas `/api/admin/*` retornam 401 sem autenticação
- **Criação de usuário**: Admin cria usuários (201), não expõe `password_hash` na listagem
- **Usuário comum**: Loga com role `user`, `isAdmin: false`, recebe 403 em `/api/admin/*`
- **Revogação de sessão**: Admin revoga sessão → usuário recebe 401 em `/api/auth/me`
- **Desativação**: Admin desativa usuário → login retorna 401
- **Métricas VPS/Custos**: Proxy autenticado para `trailer.example`, usa `COST_VPS_MONTHLY` e `COST_CURRENCY` configuráveis

## Mocks e Utilitários
- `makeKv()`: KV em memória (Map) para testes isolados
- `makeEnv()`: Environment padrão com secrets de teste
- `mockFetch()`: Intercepta `fetch` global para simular upstreams
- `login()` / `authed()`: Helpers para fluxo de autenticação
- `resetRateLimits()`: Limpa rate limits entre testes