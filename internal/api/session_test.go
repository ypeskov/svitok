package api

import (
	"bufio"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/vault"
)

// sessionEnv is a server with a session store on disk and a clock the
// test moves.
type sessionEnv struct {
	t     *testing.T
	ts    *httptest.Server
	auth  *auth.Manager
	state string
	mu    sync.Mutex
	now   time.Time
}

func (e *sessionEnv) advance(d time.Duration) {
	e.mu.Lock()
	e.now = e.now.Add(d)
	e.mu.Unlock()
}

func (e *sessionEnv) clock() time.Time {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.now
}

func newSessionEnv(t *testing.T) *sessionEnv {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	os.MkdirAll(root, 0o755)
	os.WriteFile(filepath.Join(root, "note.md"), []byte("hello\n"), 0o644)
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "safety")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	e := &sessionEnv{t: t, state: filepath.Join(base, "state"), now: time.Now()}
	e.auth, err = auth.New(auth.Options{DevToken: testToken, StateDir: e.state, Clock: e.clock})
	if err != nil {
		t.Fatal(err)
	}
	srv := New(v, Options{Auth: e.auth, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	srv.sessionCheck = 20 * time.Millisecond
	e.ts = httptest.NewServer(srv.Handler())
	t.Cleanup(e.ts.Close)
	return e
}

func (e *sessionEnv) get(p, id string) *http.Response {
	e.t.Helper()
	req, _ := http.NewRequest("GET", e.ts.URL+p, nil)
	req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: id})
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	io.Copy(io.Discard, res.Body)
	res.Body.Close()
	return res
}

func sentCookie(res *http.Response) *http.Cookie {
	for _, c := range res.Cookies() {
		if c.Name == auth.CookieName {
			return c
		}
	}
	return nil
}

// Signing in sets a cookie that lives as long as the session; a use more
// than an hour later sends it again with a later end, and uses in between
// do not send it at all.
func TestSessionCookieSlides(t *testing.T) {
	e := newSessionEnv(t)
	req, _ := http.NewRequest("POST", e.ts.URL+"/api/login", strings.NewReader(`{"token":"`+testToken+`"}`))
	req.Header.Set(csrfHeader, csrfValue)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	first := sentCookie(res)
	if res.StatusCode != http.StatusNoContent || first == nil {
		t.Fatalf("sign-in: %d", res.StatusCode)
	}
	week := int(auth.DefaultIdle / time.Second)
	if first.MaxAge != week || time.Until(first.Expires) < auth.DefaultIdle-time.Minute {
		t.Fatalf("cookie at sign-in: Max-Age %d, Expires %v", first.MaxAge, first.Expires)
	}
	id := first.Value

	for range 3 {
		e.advance(10 * time.Minute)
		if res := e.get("/api/tree", id); res.StatusCode != http.StatusOK || sentCookie(res) != nil {
			t.Fatalf("within the hour: %d, cookie %v", res.StatusCode, sentCookie(res))
		}
	}
	e.advance(31 * time.Minute)
	time.Sleep(1100 * time.Millisecond) // Expires has a resolution of a second
	res = e.get("/api/tree", id)
	again := sentCookie(res)
	if res.StatusCode != http.StatusOK || again == nil {
		t.Fatalf("after the hour: %d, no cookie", res.StatusCode)
	}
	if again.Value != id || again.MaxAge != week || !again.Expires.After(first.Expires) || !again.HttpOnly ||
		again.SameSite != http.SameSiteStrictMode || again.Path != "/" {
		t.Fatalf("cookie sent again: %+v (first expired %v)", again, first.Expires)
	}

	// The event stream counts as a use too, when it is opened.
	e.advance(61 * time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sreq, _ := http.NewRequestWithContext(ctx, "GET", e.ts.URL+"/api/events", nil)
	sreq.AddCookie(&http.Cookie{Name: auth.CookieName, Value: id})
	sres, err := http.DefaultClient.Do(sreq)
	if err != nil {
		t.Fatal(err)
	}
	defer sres.Body.Close()
	if sres.StatusCode != http.StatusOK || sentCookie(sres) == nil {
		t.Fatalf("event stream: %d, cookie %v", sres.StatusCode, sentCookie(sres))
	}

	// A week without use: refused.
	cancel()
	e.advance(auth.DefaultIdle + time.Minute)
	if res := e.get("/api/tree", id); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after a week unused: %d", res.StatusCode)
	}
}

// revoke-all from the command line ends a session whose event stream is
// open at that moment: the stream says so and closes, and the session's
// next request gets 401.
func TestRevokeAllEndsAnOpenEventStream(t *testing.T) {
	e := newSessionEnv(t)
	id, err := e.auth.NewSession("dev", "")
	if err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest("GET", e.ts.URL+"/api/events", nil)
	req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: id})
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	lines := make(chan string, 16)
	go func() {
		sc := bufio.NewScanner(res.Body)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()
	if l := <-lines; l != "event: hello" {
		t.Fatalf("first line %q", l)
	}
	e.advance(time.Second)
	if n, err := auth.RevokeAll(e.state, 0, e.clock()); err != nil || n != 1 {
		t.Fatalf("revoke-all: %d, %v", n, err)
	}
	e.advance(time.Second)
	ended, closed := false, false
	timeout := time.After(5 * time.Second)
	for !closed {
		select {
		case l, ok := <-lines:
			if !ok {
				closed = true
			} else if l == "event: session-ended" {
				ended = true
			}
		case <-timeout:
			t.Fatal("the stream is still open after revoke-all")
		}
	}
	if !ended {
		t.Error("the stream closed without saying the session ended")
	}
	if res := e.get("/api/tree", id); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after revoke-all: %d", res.StatusCode)
	}
}

// A stream opened with the development token (no session) is not closed
// by the session check.
func TestBearerEventStreamIsNotCut(t *testing.T) {
	e := newSessionEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", e.ts.URL+"/api/events", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body) // ends when the context does
	if strings.Contains(string(body), "session-ended") {
		t.Fatal("a token stream was cut")
	}
}
