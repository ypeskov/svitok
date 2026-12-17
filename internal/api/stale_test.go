package api

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
)

// A page loaded from an earlier build is told so, on any request, signed
// in or not, instead of looking like a cross-site request or a wrong
// password. A real cross-site request is still refused as before.
func TestStaleClient(t *testing.T) {
	e := setup(t, func(e *env, opt *Options, dir string) {
		opt.Static = fstest.MapFS{
			"index.html": {Data: []byte(`<!doctype html><meta name="svitok-build" content="" /><title>app</title>`)},
		}
	})
	_, page := e.get("/v/note.md")
	m := regexp.MustCompile(`<meta name="svitok-build" content="([0-9a-f]{16})" />`).FindStringSubmatch(page)
	if m == nil {
		t.Fatalf("the page does not carry a build id: %q", page)
	}
	build := header(buildHeader, m[1])
	old := header(buildHeader, "0123456789abcdef")
	oldName := header(csrfHeader, "vault-webui") // what the bundle sent before the rename
	stale := func(what string, res *http.Response, body string) {
		t.Helper()
		if res.StatusCode != http.StatusConflict || !strings.Contains(body, `"error":"stale_client"`) {
			t.Errorf("%s: %d %s, want 409 stale_client", what, res.StatusCode, body)
		}
		if res.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("%s: Cache-Control %q", what, res.Header.Get("Cache-Control"))
		}
	}
	login := `{"token":"` + testToken + `"}`
	save := `{"path":"note.md","content":"changed\n","base":"x"}`

	// Not signed in: the sign-in form of an old page, with right and wrong credentials.
	res, body := e.do("POST", "/api/login", login, csrf, old)
	stale("sign-in from another build", res, body)
	if len(res.Cookies()) != 0 {
		t.Error("a stale page was signed in")
	}
	res, body = e.do("POST", "/api/login", `{"token":"wrong"}`, oldName)
	stale("sign-in with the old header value", res, body)
	res, body = e.get("/api/auth/methods", csrf, old)
	stale("sign-in methods from another build", res, body)
	// A refused stale sign-in is not a failed attempt: it does not use up the rate limit.
	for range 10 {
		e.do("POST", "/api/login", `{"token":"wrong"}`, csrf, old)
	}
	id := e.login()

	// Signed in.
	res, body = e.do("DELETE", "/api/file", `{"path":"note.md","base":"x"}`, cookie(id), csrf, old)
	stale("delete from another build", res, body)
	res, body = e.do("POST", "/api/rename", `{"from":"note.md","to":"n2.md","base":"x"}`, cookie(id), csrf, old)
	stale("rename from another build", res, body)
	res, body = e.do("PUT", "/api/file", save, cookie(id), oldName)
	stale("save with the old header value", res, body)
	res, body = e.get("/api/tree", cookie(id), csrf, old)
	stale("read from another build", res, body)
	res, body = e.do("POST", "/api/logout", `{}`, cookie(id), oldName)
	stale("sign-out with the old header value", res, body)
	if data, _ := os.ReadFile(filepath.Join(e.root, "note.md")); string(data) != "hello\n" {
		t.Errorf("a refused request changed the note: %q", data)
	}
	if _, err := os.Stat(filepath.Join(e.root, "n2.md")); err == nil {
		t.Error("a refused rename happened")
	}

	// The one thing a stale page may still do is save: text typed around the
	// upgrade must not be lost with a tab that is closed before its owner
	// saw the banner. The save is checked like any other, and its answer
	// tells the page that it is stale.
	res, body = e.do("PUT", "/api/file", save, cookie(id), csrf, old)
	if res.StatusCode != http.StatusConflict || !strings.Contains(body, `"error":"conflict"`) || res.Header.Get(staleHeader) != "1" {
		t.Errorf("save with a wrong base from another build: %d %s, %s=%q", res.StatusCode, body, staleHeader, res.Header.Get(staleHeader))
	}
	_, meta := e.get("/api/file?meta=1&path=note.md", cookie(id))
	hash := regexp.MustCompile(`"hash":"([0-9a-f]+)"`).FindStringSubmatch(meta)
	if hash == nil {
		t.Fatalf("no version in %s", meta)
	}
	res, body = e.do("PUT", "/api/file", `{"path":"note.md","content":"hello\nmore\n","base":"`+hash[1]+`"}`, cookie(id), csrf, old)
	if res.StatusCode != http.StatusOK || res.Header.Get(staleHeader) != "1" {
		t.Errorf("save from another build: %d %s, %s=%q", res.StatusCode, body, staleHeader, res.Header.Get(staleHeader))
	}
	if data, _ := os.ReadFile(filepath.Join(e.root, "note.md")); string(data) != "hello\nmore\n" {
		t.Errorf("the note after a save from another build: %q", data)
	}
	// Not without a session, and not past the other checks.
	if res, _ := e.do("PUT", "/api/file", save, csrf, old); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("save from another build without a session: %d", res.StatusCode)
	}
	res, body = e.do("PUT", "/api/file", `{"path":"note.md","content":"x","base":"`+hash[1]+`"}`, cookie(id), old)
	stale("save from another build without the request header", res, body)
	if res, _ := e.do("PUT", "/api/file", save, cookie(id), csrf, build); res.Header.Get(staleHeader) != "" {
		t.Error("the current build was told it is stale")
	}

	// Scripts are not pages: with an Authorization header nothing is checked.
	if res, _ := e.get("/api/tree", bearer, header(csrfHeader, "XMLHttpRequest"), old); res.StatusCode != http.StatusOK {
		t.Errorf("a script with its own header value: %d", res.StatusCode)
	}

	// The current build, and clients that name no build, work as before.
	if res, body := e.do("PUT", "/api/file", save, cookie(id), csrf, build); !strings.Contains(body, `"error":"conflict"`) {
		t.Errorf("save from the current build: %d %s", res.StatusCode, body)
	}
	if res, _ := e.get("/api/tree", cookie(id), csrf, build); res.StatusCode != http.StatusOK {
		t.Errorf("read from the current build: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/tree", cookie(id)); res.StatusCode != http.StatusOK {
		t.Errorf("read without a build id: %d", res.StatusCode)
	}
	if res, _ := e.get("/api/tree", bearer); res.StatusCode != http.StatusOK {
		t.Errorf("read with the development token: %d", res.StatusCode)
	}

	// Another site gets the plain refusal, whatever it claims about its build.
	for name, o := range map[string]reqOpt{
		"another origin": header("Origin", "https://evil.example"),
		"cross-site":     header("Sec-Fetch-Site", "cross-site"),
	} {
		for what, h := range map[string]reqOpt{"an old build id": old, "the old header value": oldName} {
			res, body := e.do("PUT", "/api/file", save, cookie(id), o, h)
			if res.StatusCode != http.StatusForbidden || strings.Contains(body, "stale") {
				t.Errorf("%s with %s: %d %s", name, what, res.StatusCode, body)
			}
			res, body = e.do("POST", "/api/login", login, o, h)
			if res.StatusCode != http.StatusForbidden || strings.Contains(body, "stale") {
				t.Errorf("sign-in from %s with %s: %d %s", name, what, res.StatusCode, body)
			}
		}
	}
	// No header at all is still a refused write, not a stale page.
	if res, body := e.do("PUT", "/api/file", save, cookie(id)); res.StatusCode != http.StatusForbidden || strings.Contains(body, "stale") {
		t.Errorf("write without any header: %d %s", res.StatusCode, body)
	}

	// Pages are served to anybody: a reload must always get through.
	if res, _ := e.get("/", old, oldName); res.StatusCode != http.StatusOK || res.Header.Get("Cache-Control") != "no-cache" {
		t.Errorf("page for a stale client: %d, Cache-Control %q", res.StatusCode, res.Header.Get("Cache-Control"))
	}
}

// The build id follows the content of the frontend, and a frontend
// without the placeholder is served unchanged.
func TestBuildID(t *testing.T) {
	id := func(index string) string {
		e := setup(t, func(e *env, opt *Options, dir string) {
			opt.Static = fstest.MapFS{"index.html": {Data: []byte(index)}}
		})
		_, page := e.get("/")
		m := regexp.MustCompile(`name="svitok-build" content="([^"]*)"`).FindStringSubmatch(page)
		if m == nil {
			t.Fatalf("no build id in %q", page)
		}
		return m[1]
	}
	a := id(`<meta name="svitok-build" content="" /><script src="/assets/app-AAAA.js"></script>`)
	b := id(`<meta name="svitok-build" content="" /><script src="/assets/app-BBBB.js"></script>`)
	if a == "" || a == b || a != id(`<meta name="svitok-build" content="" /><script src="/assets/app-AAAA.js"></script>`) {
		t.Errorf("build ids: %q, %q", a, b)
	}
	e := setup(t)
	if _, page := e.get("/"); page != "<!doctype html><title>app</title>" {
		t.Errorf("a page without the placeholder was changed: %q", page)
	}
	// No frontend at all: nothing to be stale against.
	e = setup(t, func(e *env, opt *Options, dir string) { opt.Static = nil })
	if res, _ := e.get("/api/tree", cookie(e.login()), csrf, header(buildHeader, "anything")); res.StatusCode != http.StatusOK {
		t.Errorf("API-only server: %d", res.StatusCode)
	}
}
