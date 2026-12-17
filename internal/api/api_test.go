package api

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/vault"
)

const testToken = "test-token-0123456789abcdef"

var noRedirect = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

type env struct {
	t    *testing.T
	ts   *httptest.Server
	root string
	host string // Host header to send, when the server has a public URL
	totp []byte
	idp  *fakeIDP
	auth *auth.Manager
}

func setup(t *testing.T, configure ...func(e *env, opt *Options, dir string)) *env {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	files := map[string]string{
		"note.md":                "hello\n",
		"dir/pic.svg":            `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
		"dir/data.bin":           "\xff\xfe\x00binary",
		"Assistant/logs/chat.md": "SECRET_MARKER\n",
		".obsidian/app.json":     "{}",
	}
	for p, c := range files {
		full := filepath.Join(root, p)
		os.MkdirAll(filepath.Dir(full), 0o755)
		if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// The default list hides the dot-folders only; the folder of this
	// fixture is named as an installation would name its own.
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "safety"), Excluded: []string{"Assistant/logs", ".obsidian", ".trash"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	static := fstest.MapFS{
		"index.html":    {Data: []byte("<!doctype html><title>app</title>")},
		"assets/app.js": {Data: []byte("console.log(1)")},
	}
	e := &env{t: t, root: root}
	opt := Options{Auth: auth.NewDev(testToken), Static: static, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	for _, c := range configure {
		c(e, &opt, base)
	}
	e.auth = opt.Auth
	e.ts = httptest.NewServer(New(v, opt).Handler())
	t.Cleanup(e.ts.Close)
	return e
}

type reqOpt func(*http.Request)

func bearer(r *http.Request) { r.Header.Set("Authorization", "Bearer "+testToken) }
func csrf(r *http.Request)   { r.Header.Set(csrfHeader, csrfValue) }
func cookie(id string) reqOpt {
	return func(r *http.Request) { r.AddCookie(&http.Cookie{Name: auth.CookieName, Value: id}) }
}
func header(k, v string) reqOpt                                   { return func(r *http.Request) { r.Header.Set(k, v) } }
func (e *env) get(p string, o ...reqOpt) (*http.Response, string) { return e.do("GET", p, "", o...) }

func (e *env) do(method, p, body string, opts ...reqOpt) (*http.Response, string) {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.ts.URL+p, strings.NewReader(body))
	if e.host != "" {
		req.Host = e.host
	}
	for _, o := range opts {
		o(req)
	}
	res, err := noRedirect.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

func (e *env) login() string {
	e.t.Helper()
	res, body := e.do("POST", "/api/login", `{"token":"`+testToken+`"}`, csrf)
	if res.StatusCode != http.StatusNoContent {
		e.t.Fatalf("login: %d %s", res.StatusCode, body)
	}
	for _, c := range res.Cookies() {
		if c.Name == auth.CookieName {
			if !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" {
				e.t.Errorf("cookie attributes: %+v", c)
			}
			return c.Value
		}
	}
	e.t.Fatal("no session cookie")
	return ""
}

func TestAuthRequired(t *testing.T) {
	e := setup(t)
	for _, p := range []string{"/api/tree", "/api/file?path=note.md", "/api/raw?path=note.md", "/api/search?q=hello", "/api/backlinks?path=note.md", "/api/events", "/api/session", "/api/nonexistent"} {
		if res, body := e.get(p); res.StatusCode != http.StatusUnauthorized || strings.Contains(body, "hello") {
			t.Errorf("%s without credentials: %d %q", p, res.StatusCode, body)
		}
		if res, _ := e.get(p, header("Authorization", "Bearer wrong")); res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s with a wrong token: %d", p, res.StatusCode)
		}
		if res, _ := e.get(p, cookie("made-up-session")); res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s with a made-up cookie: %d", p, res.StatusCode)
		}
	}
	for _, m := range []string{"PUT", "DELETE"} {
		if res, _ := e.do(m, "/api/file", `{"path":"note.md","content":"x","base":""}`, csrf); res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s without credentials: %d", m, res.StatusCode)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(e.root, "note.md")); string(b) != "hello\n" {
		t.Fatal("file modified without credentials")
	}
}

func TestSessionAndCSRF(t *testing.T) {
	e := setup(t)
	if res, _ := e.do("POST", "/api/login", `{"token":"wrong"}`, csrf); res.StatusCode != http.StatusUnauthorized || len(res.Cookies()) != 0 {
		t.Fatalf("wrong token: %d", res.StatusCode)
	}
	if res, _ := e.do("POST", "/api/login", `{"token":"`+testToken+`"}`); res.StatusCode != http.StatusForbidden {
		t.Fatalf("login without the CSRF header: %d", res.StatusCode)
	}
	id := e.login()
	if res, _ := e.get("/api/session", cookie(id)); res.StatusCode != http.StatusOK {
		t.Fatalf("session: %d", res.StatusCode)
	}

	save := `{"path":"note.md","content":"changed\n","base":"x"}`
	// A cross-site form or fetch cannot set the custom header.
	if res, _ := e.do("PUT", "/api/file", save, cookie(id)); res.StatusCode != http.StatusForbidden {
		t.Errorf("write without the CSRF header: %d", res.StatusCode)
	}
	if res, _ := e.do("PUT", "/api/file", save, cookie(id), csrf, header("Origin", "https://evil.example")); res.StatusCode != http.StatusForbidden {
		t.Errorf("write from another origin: %d", res.StatusCode)
	}
	if res, _ := e.do("PUT", "/api/file", save, cookie(id), csrf, header("Sec-Fetch-Site", "cross-site")); res.StatusCode != http.StatusForbidden {
		t.Errorf("cross-site write: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/file?path=note.md", cookie(id), header("Sec-Fetch-Site", "cross-site")); res.StatusCode != http.StatusForbidden {
		t.Errorf("cross-site read: %d", res.StatusCode)
	}
	// Same origin, with the header: reaches the handler (409: base is stale).
	origin := header("Origin", e.ts.URL)
	if res, _ := e.do("PUT", "/api/file", save, cookie(id), csrf, origin, header("Sec-Fetch-Site", "same-origin")); res.StatusCode != http.StatusConflict {
		t.Errorf("legitimate write: %d", res.StatusCode)
	}

	if res, _ := e.do("POST", "/api/logout", `{}`, cookie(id), csrf); res.StatusCode != http.StatusNoContent {
		t.Fatalf("logout: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/session", cookie(id)); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("session must be dead after logout: %d", res.StatusCode)
	}
}

func TestLoginRateLimit(t *testing.T) {
	e := setup(t)
	limited := false
	for range 8 {
		res, _ := e.do("POST", "/api/login", `{"token":"wrong"}`, csrf)
		limited = limited || res.StatusCode == http.StatusTooManyRequests
	}
	if !limited {
		t.Fatal("repeated wrong logins were never limited")
	}
	if res, _ := e.do("POST", "/api/login", `{"token":"`+testToken+`"}`, csrf); res.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("the right token must also wait: %d", res.StatusCode)
	}
}

func TestSecurityHeadersAndStatic(t *testing.T) {
	e := setup(t)
	for _, p := range []string{"/", "/v/some/note.md", "/assets/app.js", "/api/tree", "/api/login"} {
		res, _ := e.get(p)
		for _, h := range []string{"Content-Security-Policy", "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy"} {
			if res.Header.Get(h) == "" {
				t.Errorf("%s: missing %s", p, h)
			}
		}
		if csp := res.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") || strings.Contains(csp, "unsafe-eval") || !strings.Contains(csp, "frame-ancestors 'none'") {
			t.Errorf("%s: weak CSP %q", p, csp)
		}
	}
	// Note addresses are served by the app, without credentials: the page
	// itself holds nothing from the vault.
	res, body := e.get("/v/Assistant/logs/chat.md")
	if res.StatusCode != 200 || !strings.Contains(body, "<title>app</title>") || strings.Contains(body, "SECRET") {
		t.Errorf("SPA fallback: %d %q", res.StatusCode, body)
	}
	if res, _ := e.get("/assets/app.js"); !strings.Contains(res.Header.Get("Cache-Control"), "immutable") {
		t.Error("assets must be cacheable")
	}
	if res, _ := e.get("/"); res.Header.Get("Cache-Control") != "no-cache" {
		t.Error("index.html must be revalidated")
	}
	if res, _ := e.do("POST", "/v/x", ""); res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST to a page: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/tree", bearer); res.Header.Get("Cache-Control") != "no-store" {
		t.Error("API responses must not be stored")
	}
}

func TestRaw(t *testing.T) {
	e := setup(t)
	res, body := e.get("/api/raw?path=dir/pic.svg", bearer)
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "image/svg+xml" || !strings.Contains(body, "<svg") {
		t.Fatalf("svg: %d %s", res.StatusCode, res.Header.Get("Content-Type"))
	}
	if csp := res.Header.Get("Content-Security-Policy"); !strings.HasPrefix(csp, "sandbox") {
		t.Errorf("a vault file must be sandboxed, got %q", csp)
	}
	res, body = e.get("/api/raw?path=dir/data.bin", bearer)
	if res.Header.Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment") || !bytes.Equal([]byte(body), []byte("\xff\xfe\x00binary")) {
		t.Errorf("binary download: %v", res.Header)
	}
	// A note is never served as HTML, whatever it contains.
	res, _ = e.get("/api/raw?path=note.md", bearer)
	if ct := res.Header.Get("Content-Type"); ct != "application/octet-stream" {
		t.Errorf("markdown served as %q", ct)
	}
	for _, p := range []string{"Assistant/logs/chat.md", ".obsidian/app.json", "../vault/note.md", "missing.png"} {
		if res, body := e.get("/api/raw?path="+p, bearer); res.StatusCode == 200 || strings.Contains(body, "SECRET") {
			t.Errorf("raw %s: %d", p, res.StatusCode)
		}
	}
}

func TestMetaSearchBacklinks(t *testing.T) {
	e := setup(t)
	res, body := e.get("/api/file?meta=1&path=dir/data.bin", bearer)
	var meta struct {
		Path    string
		Version vault.Version
	}
	if json.Unmarshal([]byte(body), &meta); res.StatusCode != 200 || len(meta.Version.Hash) != 64 || strings.Contains(body, "content") {
		t.Errorf("meta: %d %s", res.StatusCode, body)
	}
	if res, _ := e.get("/api/file?path=dir/data.bin", bearer); res.StatusCode != http.StatusUnsupportedMediaType {
		t.Errorf("binary as text: %d", res.StatusCode)
	}
	if _, body := e.get("/api/search?q=hello", bearer); !strings.Contains(body, `"path":"note.md"`) {
		t.Errorf("search: %s", body)
	}
	if _, body := e.get("/api/search?q=SECRET_MARKER", bearer); strings.Contains(body, "chat.md") {
		t.Errorf("search leaked an excluded file: %s", body)
	}
	if res, _ := e.get("/api/search?q="+strings.Repeat("a", 300), bearer); res.StatusCode != http.StatusBadRequest {
		t.Errorf("long query: %d", res.StatusCode)
	}
	if res, body := e.get("/api/backlinks?path=note.md", bearer); res.StatusCode != 200 || !strings.Contains(body, `"links":[]`) {
		t.Errorf("backlinks: %d %s", res.StatusCode, body)
	}
}

// --- production configuration: password + TOTP, Google, public URL ---------

const (
	prodHost     = "vault.example.org"
	prodPassword = "a long enough password"
)

type fakeIDP struct {
	email    string
	verified bool
	nonce    string
}

func (f *fakeIDP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	payload, _ := json.Marshal(map[string]any{
		"iss": "https://accounts.google.com", "aud": "client-id", "exp": time.Now().Unix() + 300,
		"nonce": f.nonce, "email": f.email, "email_verified": f.verified,
	})
	json.NewEncoder(w).Encode(map[string]string{"id_token": "e30." + base64.RawURLEncoding.EncodeToString(payload) + ".x"})
}

func production(e *env, opt *Options, dir string) {
	hash, _ := auth.HashPassword(prodPassword)
	secret, _ := auth.NewTOTPSecret()
	m, err := auth.New(auth.Options{PasswordHash: hash, TOTPSecret: secret, StateDir: filepath.Join(dir, "state")})
	if err != nil {
		e.t.Fatal(err)
	}
	e.totp, _ = base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(secret)
	e.idp = &fakeIDP{email: "owner@example.com", verified: true}
	idp := httptest.NewServer(e.idp)
	e.t.Cleanup(idp.Close)
	google, err := auth.NewOIDC(auth.OIDCConfig{
		ClientID: "client-id", ClientSecret: "client-secret", AllowedEmail: "owner@example.com",
		RedirectURL: "https://" + prodHost + "/auth/google/callback", TokenURL: idp.URL,
	})
	if err != nil {
		e.t.Fatal(err)
	}
	opt.Auth, opt.Google, opt.PublicURL = m, google, "https://"+prodHost
	e.host = prodHost
}

// code computes the current TOTP code the way an authenticator app does.
func (e *env) code() string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(time.Now().Unix())/30)
	mac := hmac.New(sha1.New, e.totp)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	off := sum[len(sum)-1] & 0x0f
	return fmt.Sprintf("%06d", (binary.BigEndian.Uint32(sum[off:off+4])&0x7fffffff)%1_000_000)
}

func sessionCookie(res *http.Response) *http.Cookie {
	for _, c := range res.Cookies() {
		if c.Name == auth.SecureCookieName && c.MaxAge >= 0 {
			return c
		}
	}
	return nil
}

func TestPasswordSignIn(t *testing.T) {
	e := setup(t, production)
	_, body := e.get("/api/auth/methods")
	if !strings.Contains(body, `"password":true`) || !strings.Contains(body, `"google":true`) || !strings.Contains(body, `"dev":false`) {
		t.Fatalf("methods: %s", body)
	}
	attempt := func(password, code string) *http.Response {
		b, _ := json.Marshal(map[string]string{"password": password, "code": code})
		res, _ := e.do("POST", "/api/login", string(b), csrf)
		return res
	}
	for name, res := range map[string]*http.Response{
		"wrong password": attempt("wrong", e.code()),
		"wrong code":     attempt(prodPassword, "000000"),
		"no code":        attempt(prodPassword, ""),
	} {
		if res.StatusCode != http.StatusUnauthorized || sessionCookie(res) != nil {
			t.Errorf("%s: %d", name, res.StatusCode)
		}
	}
	// The development token means nothing here.
	if res, _ := e.do("POST", "/api/login", `{"token":"`+testToken+`"}`, csrf); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("dev token login in production: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/tree", bearer); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("bearer token in production: %d", res.StatusCode)
	}

	res := attempt(prodPassword, e.code())
	c := sessionCookie(res)
	if res.StatusCode != http.StatusNoContent || c == nil {
		t.Fatalf("sign-in: %d", res.StatusCode)
	}
	if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Domain != "" || c.MaxAge <= 0 {
		t.Errorf("session cookie attributes: %+v", c)
	}
	use := func(r *http.Request) { r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value}) }
	if res, _ := e.get("/api/tree", use); res.StatusCode != http.StatusOK {
		t.Fatalf("session not accepted: %d", res.StatusCode)
	}
	// The same code cannot be used for a second sign-in.
	if res := attempt(prodPassword, e.code()); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("TOTP code reused: %d", res.StatusCode)
	}

	// Sign out everywhere ends this session and any other.
	other, _ := e.auth.NewSession("password", "another device")
	if res, _ := e.do("POST", "/api/logout-all", "", use); res.StatusCode != http.StatusForbidden {
		t.Errorf("logout-all without the CSRF header: %d", res.StatusCode)
	}
	if res, _ := e.do("POST", "/api/logout-all", "", use, csrf); res.StatusCode != http.StatusNoContent {
		t.Fatalf("logout-all: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/tree", use); res.StatusCode != http.StatusUnauthorized {
		t.Error("session alive after signing out everywhere")
	}
	if e.auth.Valid(other) {
		t.Error("the other device is still signed in")
	}
}

func TestGoogleSignIn(t *testing.T) {
	e := setup(t, production)
	begin := func() (flow *http.Cookie, state string) {
		res, _ := e.get("/auth/google/start")
		loc, _ := url.Parse(res.Header.Get("Location"))
		if res.StatusCode != http.StatusFound || loc.Host != "accounts.google.com" {
			t.Fatalf("start: %d %s", res.StatusCode, loc)
		}
		for _, c := range res.Cookies() {
			if strings.HasSuffix(c.Name, "svitok_oauth") {
				if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || !strings.HasPrefix(c.Name, "__Host-") {
					t.Errorf("flow cookie attributes: %+v", c)
				}
				flow = c
			}
		}
		e.idp.nonce = loc.Query().Get("nonce")
		return flow, loc.Query().Get("state")
	}
	callback := func(flow *http.Cookie, state string) *http.Response {
		res, _ := e.get("/auth/google/callback?code=abc&state="+url.QueryEscape(state), func(r *http.Request) {
			if flow != nil {
				r.AddCookie(&http.Cookie{Name: flow.Name, Value: flow.Value})
			}
		})
		return res
	}

	flow, state := begin()
	res := callback(flow, state)
	if res.StatusCode != http.StatusFound || res.Header.Get("Location") != "/" || sessionCookie(res) == nil {
		t.Fatalf("valid sign-in: %d %s", res.StatusCode, res.Header.Get("Location"))
	}
	c := sessionCookie(res)
	if res, _ := e.get("/api/tree", func(r *http.Request) { r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value}) }); res.StatusCode != 200 {
		t.Fatalf("Google session not accepted: %d", res.StatusCode)
	}

	denied := func(name string, res *http.Response, want string) {
		t.Helper()
		if res.StatusCode != http.StatusFound || !strings.HasPrefix(res.Header.Get("Location"), "/?signin="+want) || sessionCookie(res) != nil {
			t.Errorf("%s: %d %s", name, res.StatusCode, res.Header.Get("Location"))
		}
	}
	// A callback without this browser's flow cookie (login CSRF).
	_, state = begin()
	denied("no flow cookie", callback(nil, state), "failed")
	// A forged state.
	flow, _ = begin()
	denied("forged state", callback(flow, "forged"), "failed")
	// Somebody else's Google account.
	flow, state = begin()
	e.idp.email = "stranger@example.com"
	denied("another account", callback(flow, state), "denied")
	// The right address, but Google has not verified it.
	flow, state = begin()
	e.idp.email, e.idp.verified = "owner@example.com", false
	denied("unverified", callback(flow, state), "denied")
	// The user pressed Cancel at Google.
	res, _ = e.get("/auth/google/callback?error=access_denied")
	denied("cancelled", res, "cancelled")
}

func TestPublicURLHardening(t *testing.T) {
	e := setup(t, production)
	res, _ := e.get("/")
	if !strings.Contains(res.Header.Get("Strict-Transport-Security"), "max-age=31536000") {
		t.Error("HSTS missing")
	}
	// Any other Host header is refused: DNS rebinding, stray virtual hosts.
	for _, host := range []string{"evil.example", "127.0.0.1:3000", prodHost + ".evil.example", ""} {
		res, body := e.do("GET", "/api/auth/methods", "", func(r *http.Request) { r.Host = host })
		if host != "" && (res.StatusCode != http.StatusMisdirectedRequest || strings.Contains(body, "password")) {
			t.Errorf("Host %q: %d", host, res.StatusCode)
		}
	}
	// Origin must be the public one exactly.
	b, _ := json.Marshal(map[string]string{"password": prodPassword, "code": e.code()})
	if res, _ := e.do("POST", "/api/login", string(b), csrf, header("Origin", "http://"+prodHost)); res.StatusCode != http.StatusForbidden {
		t.Errorf("sign-in from the http origin: %d", res.StatusCode)
	}
	if res, _ := e.do("POST", "/api/login", string(b), csrf, header("Origin", "https://"+prodHost)); res.StatusCode != http.StatusNoContent {
		t.Errorf("sign-in from the public origin: %d", res.StatusCode)
	}
}

func TestSignInRateLimitPerClient(t *testing.T) {
	e := setup(t, production)
	from := func(ip string) reqOpt { return header("X-Forwarded-For", "9.9.9.9, "+ip) }
	body := `{"password":"wrong","code":"000000"}`
	last := 0
	for range 8 {
		res, _ := e.do("POST", "/api/login", body, csrf, from("203.0.113.7"))
		last = res.StatusCode
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("noisy client not limited: %d", last)
	}
	// The owner, coming from another address, still gets in.
	b, _ := json.Marshal(map[string]string{"password": prodPassword, "code": e.code()})
	if res, _ := e.do("POST", "/api/login", string(b), csrf, from("198.51.100.20")); res.StatusCode != http.StatusNoContent {
		t.Fatalf("owner locked out by somebody else's failures: %d", res.StatusCode)
	}
}

func TestReadOnlyMode(t *testing.T) {
	e := setup(t, func(_ *env, opt *Options, _ string) { opt.ReadOnly = true })
	for _, c := range []struct{ method, path, body string }{
		{"PUT", "/api/file", `{"path":"note.md","content":"x","base":""}`},
		{"PUT", "/api/file", `{"path":"new.md","content":"x","base":""}`},
		{"DELETE", "/api/file", `{"path":"note.md","base":"x"}`},
		{"POST", "/api/rename", `{"from":"note.md","to":"b.md","base":"x"}`},
		{"POST", "/api/mkdir", `{"path":"newdir"}`},
		{"DELETE", "/api/folder", `{"path":"dir","entries":2}`},
	} {
		if res, body := e.do(c.method, c.path, c.body, bearer); res.StatusCode != http.StatusForbidden || !strings.Contains(body, "read_only") {
			t.Errorf("%s %s: %d %s", c.method, c.path, res.StatusCode, body)
		}
	}
	if res, body := e.get("/api/file?path=note.md", bearer); res.StatusCode != 200 || !strings.Contains(body, "hello") {
		t.Errorf("reading must still work: %d", res.StatusCode)
	}
	entries, _ := os.ReadDir(e.root)
	if b, _ := os.ReadFile(filepath.Join(e.root, "note.md")); string(b) != "hello\n" || len(entries) != 4 {
		t.Errorf("the vault changed in read-only mode: %v", entries)
	}
}

func TestFolderOperations(t *testing.T) {
	e := setup(t)
	put := func(p, c string) {
		b, _ := json.Marshal(map[string]string{"path": p, "content": c, "base": ""})
		if res, body := e.do("PUT", "/api/file", string(b), bearer); res.StatusCode != 200 {
			t.Fatalf("create %s: %d %s", p, res.StatusCode, body)
		}
	}
	e.do("POST", "/api/mkdir", `{"path":"work/sub"}`, bearer)
	put("work/a.md", "see [[note]]")
	put("work/sub/b.md", "b")

	res, body := e.do("POST", "/api/rename", `{"from":"work","to":"dir/Work 2","base":""}`, bearer)
	if res.StatusCode != 200 || !strings.Contains(body, `"path":"dir/Work 2"`) || !strings.Contains(body, `"dir":true`) {
		t.Fatalf("rename folder: %d %s", res.StatusCode, body)
	}
	if b, _ := os.ReadFile(filepath.Join(e.root, "dir/Work 2/sub/b.md")); string(b) != "b" {
		t.Fatal("contents did not move")
	}
	if res, body := e.do("POST", "/api/rename", `{"from":"Assistant","to":"Wiki","base":""}`, bearer); res.StatusCode != http.StatusConflict || !strings.Contains(body, "protected") {
		t.Errorf("rename of a folder holding excluded paths: %d %s", res.StatusCode, body)
	}
	if _, body := e.get("/api/links", bearer); !strings.Contains(body, `"path":"dir/Work 2/a.md","targets":["note"]`) {
		t.Errorf("links: %s", body)
	}

	// Delete: the count the user saw must still be right.
	if res, _ := e.do("DELETE", "/api/folder", `{"path":"dir/Work 2","entries":2}`, bearer); res.StatusCode != http.StatusConflict {
		t.Errorf("stale delete: %d", res.StatusCode)
	}
	if res, body := e.do("DELETE", "/api/folder", `{"path":"dir/Work 2","entries":3}`, bearer); res.StatusCode != http.StatusNoContent {
		t.Fatalf("delete folder: %d %s", res.StatusCode, body)
	}
	if _, err := os.Stat(filepath.Join(e.root, "dir/Work 2")); !os.IsNotExist(err) {
		t.Fatal("folder still there")
	}
	if res, _ := e.do("DELETE", "/api/folder", `{"path":"Assistant","entries":0}`, bearer); res.StatusCode == http.StatusNoContent {
		t.Error("deleted a folder holding excluded paths")
	}
	if res, _ := e.do("DELETE", "/api/folder", `{"path":"Assistant/logs","entries":1}`, bearer); res.StatusCode != http.StatusNotFound {
		t.Errorf("excluded folder: %d", res.StatusCode)
	}
	if b, _ := os.ReadFile(filepath.Join(e.root, "Assistant/logs/chat.md")); string(b) != "SECRET_MARKER\n" {
		t.Fatal("excluded file harmed")
	}
}
