// Package api is the HTTP surface. Handlers translate between JSON and the
// vault layer; they know nothing about the filesystem.
package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/push"
	"github.com/ypeskov/svitok/internal/search"
	"github.com/ypeskov/svitok/internal/vault"
	"github.com/ypeskov/svitok/internal/watch"
)

const maxBody = 40 << 20

// maxStreams bounds open event streams: one person with a few tabs and
// devices needs a handful.
const maxStreams = 32

// Store is what the handlers need from the vault layer.
type Store interface {
	Read(rel string) (*vault.File, error)
	Save(rel, base string, content []byte) (*vault.File, error)
	Delete(rel, base string) error
	Rename(from, to, base string) (*vault.File, error)
	Stat(rel string) (*vault.Entry, error)
	RenameDir(from, to string) (string, error)
	RemoveDir(rel string, entries int) error
	Mkdir(rel string) error
	Walk(fn func(vault.Entry)) error
}

// Options are the server's settings beyond the vault itself.
type Options struct {
	Auth      *auth.Manager
	Google    *auth.OIDC   // nil: no Google sign-in
	Static    fs.FS        // built frontend; nil serves the API only
	PublicURL string       // e.g. https://vault.example.org; empty for local development
	ReadOnly  bool         // refuse every change to the vault
	Push      *push.Pusher // nil: push on write is off
	// Known returns the watcher's record of every visible file; nil: the
	// tree is served without content hashes.
	Known func() map[string]watch.Known
	Log   *slog.Logger
}

// Server holds the handlers' dependencies.
type Server struct {
	store  Store
	search *search.Searcher
	auth   *auth.Manager
	google *auth.OIDC
	static fs.FS
	log    *slog.Logger
	hub    *hub
	push   *push.Pusher
	known  func() map[string]watch.Known

	sessionCheck time.Duration // how often an open event stream checks that its session lives

	readOnly bool
	secure   bool            // served over HTTPS: Secure cookies, HSTS
	origin   string          // scheme://host of PublicURL, "" in development
	hosts    map[string]bool // Host headers answered when PublicURL is set

	build string // identifies the frontend this server serves; "" without one
	index []byte // index.html with the build id filled in
}

// New builds the API.
func New(store Store, opt Options) *Server {
	s := &Server{
		store: store, search: search.New(store), auth: opt.Auth, google: opt.Google,
		static: opt.Static, log: opt.Log, hub: newHub(), readOnly: opt.ReadOnly, push: opt.Push, known: opt.Known,
		sessionCheck: 5 * time.Second,
	}
	if u, err := url.Parse(opt.PublicURL); err == nil && opt.PublicURL != "" {
		s.secure = u.Scheme == "https"
		s.origin = u.Scheme + "://" + u.Host
		s.hosts = map[string]bool{u.Host: true}
	}
	if s.static != nil {
		if index, err := fs.ReadFile(s.static, "index.html"); err == nil {
			// index.html names every script and style by a content hash,
			// so its own hash changes whenever the frontend does.
			sum := sha256.Sum256(index)
			s.build = hex.EncodeToString(sum[:8])
			s.index = bytes.Replace(index, []byte(buildPlaceholder), []byte(`name="svitok-build" content="`+s.build+`"`), 1)
		}
	}
	return s
}

// PublishChange forwards a watcher event to connected clients.
func (s *Server) PublishChange(e watch.Event) { s.hub.publish("change", e) }

// PublishLateConflict forwards a late conflict to connected clients.
func (s *Server) PublishLateConflict(c vault.LateConflict) { s.hub.publish("late-conflict", c) }

// PublishPushState tells connected clients whether a saved version has
// reached the cloud.
func (s *Server) PublishPushState(st push.State) { s.hub.publish("push-state", st) }

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	private := http.NewServeMux()
	private.HandleFunc("GET /api/session", s.session)
	private.HandleFunc("POST /api/logout-all", s.logoutAll)
	private.HandleFunc("GET /api/tree", s.tree)
	private.HandleFunc("GET /api/file", s.getFile)
	private.HandleFunc("PUT /api/file", s.writable(s.putFile))
	private.HandleFunc("DELETE /api/file", s.writable(s.deleteFile))
	private.HandleFunc("POST /api/rename", s.writable(s.rename))
	private.HandleFunc("POST /api/mkdir", s.writable(s.mkdir))
	private.HandleFunc("DELETE /api/folder", s.writable(s.deleteFolder))
	private.HandleFunc("GET /api/links", s.links)
	private.HandleFunc("GET /api/raw", s.raw)
	private.HandleFunc("GET /api/search", s.searchText)
	private.HandleFunc("GET /api/backlinks", s.backlinks)
	private.HandleFunc("GET /api/events", s.events)
	private.HandleFunc("GET /api/push-state", s.pushState)

	root := http.NewServeMux()
	root.HandleFunc("GET /api/auth/methods", s.methods)
	root.HandleFunc("POST /api/login", s.login)
	root.HandleFunc("POST /api/logout", s.logout)
	root.HandleFunc("GET /auth/google/start", s.googleStart)
	root.HandleFunc("GET /auth/google/callback", s.googleCallback)
	root.Handle("/api/", s.requireAuth(private))
	root.HandleFunc("/", s.serveStatic)
	return s.checkHost(s.securityHeaders(s.refuseStale(root)))
}

// checkHost refuses requests addressed to a name this server is not
// published under. That defeats DNS rebinding and keeps cookies and
// redirects tied to one origin.
func (s *Server) checkHost(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.hosts != nil && !s.hosts[r.Host] {
			http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// writable guards the handlers that change the vault. In read-only mode
// (used for a trial run next to the other writers) they all refuse.
func (s *Server) writable(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.readOnly {
			writeErr(w, http.StatusForbidden, "read_only", "the server is in read-only mode")
			return
		}
		next(w, r)
	}
}

// csrfHeader must accompany every state-changing request made with a
// session cookie. A cross-site page cannot set a custom header without a
// CORS preflight, which this server never answers.
const csrfHeader = "X-Requested-With"
const csrfValue = "svitok"

// buildHeader carries the build id of the frontend that makes a request:
// the value the server wrote into the page it was loaded from (see
// buildPlaceholder).
const buildHeader = "X-Svitok-Build"

// buildPlaceholder is the tag in index.html the build id is written into.
const buildPlaceholder = `name="svitok-build" content=""`

// staleHeader marks the answer to a request that was let through although
// it came from a stale page (see refuseStale).
const staleHeader = "X-Svitok-Stale"

// refuseStale answers a page that was loaded from another build of the
// frontend, which a tab left open across an upgrade is, with 409
// stale_client, so that it can say so and offer a reload. Such a page may
// speak to an API that has changed since; before this check, its sign-in
// form failed in a way that looked like wrong credentials.
//
// Two things give a stale page away: a build id that is not this
// server's, and, for pages older than the build id, a csrfHeader with a
// value this server does not use (the header was renamed once already).
//
// One request of a stale page is let through: saving a note. Text typed
// around the moment of the upgrade would otherwise be lost when the tab
// is closed or put away before its owner has seen the banner; the save a
// page makes on its way out has nobody to report a refusal to. A save
// names the version it replaces and is checked like any other, and the
// answer carries staleHeader, so the page still learns that it is stale.
//
// A stale page is one of our own: the request must be same-origin. What a
// browser marks as coming from another site goes on to the usual checks
// and their plain 403. Requests that name no build and no csrfHeader
// (the event stream, images) and requests with an Authorization header
// (scripts) are not affected. This is not a security check: the build id
// is public, and sending the right one earns nothing.
func (s *Server) refuseStale(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || r.Header.Get("Authorization") != "" || !s.sameOrigin(r) {
			next.ServeHTTP(w, r)
			return
		}
		build, csrf := r.Header.Get(buildHeader), r.Header.Get(csrfHeader)
		otherBuild := s.build != "" && build != "" && build != s.build
		if otherBuild && csrf == csrfValue && r.Method == http.MethodPut && r.URL.Path == "/api/file" {
			w.Header().Set(staleHeader, "1")
			next.ServeHTTP(w, r)
			return
		}
		if otherBuild || (csrf != "" && csrf != csrfValue) {
			// Both come from a client that has not signed in: log a bounded part.
			s.log.Info("stale page refused", "path", r.URL.Path[:min(len(r.URL.Path), 64)], "build", build[:min(len(build), 32)], "client", clientAddr(r))
			w.Header().Set("Cache-Control", "no-store")
			writeErr(w, http.StatusConflict, "stale_client", "this page was loaded before the server was upgraded; reload it")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// sameOrigin rejects requests a browser marks as coming from another site.
func (s *Server) sameOrigin(r *http.Request) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		if s.origin != "" {
			return origin == s.origin
		}
		return origin == "http://"+r.Host || origin == "https://"+r.Host
	}
	return true
}

func safeMethod(m string) bool { return m == http.MethodGet || m == http.MethodHead }

func (s *Server) cookieName() string {
	if s.secure {
		return auth.SecureCookieName
	}
	return auth.CookieName
}

// sessionKey carries the id of the session a request was let in with.
type sessionKey struct{}

// sessionID returns the session cookie's value, or "".
func (s *Server) sessionID(r *http.Request) string {
	if c, err := r.Cookie(s.cookieName()); err == nil {
		return c.Value
	}
	return ""
}

func (s *Server) requireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
			// Development only: the token is not configurable together
			// with a public URL.
			if s.auth.DevTokenValid(strings.TrimPrefix(h, "Bearer ")) {
				next.ServeHTTP(w, r)
				return
			}
		} else if id := s.sessionID(r); id != "" && s.auth.Alive(id) {
			// A refused request is no use of the session.
			if !s.sameOrigin(r) || (!safeMethod(r.Method) && r.Header.Get(csrfHeader) != csrfValue) {
				writeErr(w, http.StatusForbidden, "forbidden", "cross-site request refused")
				return
			}
			// Every other request is: the session then lives Idle from now.
			if ok, extended := s.auth.Use(id, clientAddr(r)); ok {
				if extended {
					s.sendSessionCookie(w, id)
				}
				next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), sessionKey{}, id)))
				return
			}
		}
		writeErr(w, http.StatusUnauthorized, "unauthorized", "authentication required")
	})
}

// --- wire types ------------------------------------------------------------

type fileDTO struct {
	Path     string        `json:"path"`
	Content  string        `json:"content"`
	Version  vault.Version `json:"version"`
	Unstable bool          `json:"unstable,omitempty"`
}

type errorDTO struct {
	Error   string   `json:"error"`
	Message string   `json:"message"`
	Current *fileDTO `json:"current,omitempty"` // conflict: the disk state; absent if the file is gone
	Deleted bool     `json:"deleted,omitempty"` // conflict: the file no longer exists
}

func toDTO(f *vault.File) *fileDTO {
	return &fileDTO{Path: f.Path, Content: string(f.Content), Version: f.Version, Unstable: f.Unstable}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, errorDTO{Error: code, Message: msg})
}

// fail maps vault errors to HTTP responses.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var ce *vault.ConflictError
	switch {
	case errors.As(err, &ce):
		dto := errorDTO{Error: "conflict", Message: "the file changed on disk"}
		if ce.Current == nil {
			dto.Deleted = true
		} else if utf8.Valid(ce.Current.Content) {
			dto.Current = toDTO(ce.Current)
		}
		writeJSON(w, http.StatusConflict, dto)
	case errors.Is(err, vault.ErrNotFound), errors.Is(err, vault.ErrExcluded):
		// Excluded paths answer exactly like missing ones.
		writeErr(w, http.StatusNotFound, "not_found", "no such file")
	case errors.Is(err, vault.ErrExists):
		writeErr(w, http.StatusConflict, "exists", "a file with this name already exists (names are compared ignoring case and Unicode normalization)")
	case errors.Is(err, vault.ErrProtected):
		writeErr(w, http.StatusConflict, "protected", "the folder contains files this server does not show")
	case errors.Is(err, vault.ErrAmbiguous):
		writeErr(w, http.StatusConflict, "ambiguous", "several files differ only by Unicode normalization")
	case errors.Is(err, vault.ErrInvalidPath), errors.Is(err, vault.ErrNotRegular):
		writeErr(w, http.StatusBadRequest, "invalid_path", "invalid path")
	case errors.Is(err, vault.ErrTooLarge):
		writeErr(w, http.StatusRequestEntityTooLarge, "too_large", "file too large")
	default:
		s.log.Error("request failed", "method", r.Method, "url", r.URL.Path, "err", err)
		writeErr(w, http.StatusInternalServerError, "internal", "internal error")
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "malformed request body")
		return false
	}
	return true
}

// --- handlers --------------------------------------------------------------

// hashedEntry is a tree entry with the content hash the watcher last saw.
type hashedEntry struct {
	vault.Entry
	Hash string `json:"hash,omitempty"`
}

// tree lists every visible file and folder. With hashes=1 each file also
// carries the content hash the watcher holds for it, for a client that
// keeps a copy of the vault and wants to know what to fetch again.
//
// The listing is still the vault's own walk, so nothing the walk hides can
// appear here; the watcher is only looked up by the paths it yields. A hash
// is given only if the watcher saw the file with the size and mtime it has
// now. It is a hint: the version of a file is what reading it returns.
func (s *Server) tree(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("hashes") == "1" {
		var known map[string]watch.Known
		if s.known != nil {
			known = s.known()
		}
		entries := []hashedEntry{}
		err := s.store.Walk(func(e vault.Entry) {
			he := hashedEntry{Entry: e}
			if k, ok := known[e.Path]; ok && !e.Dir && k.Size == e.Size && k.MtimeNs == e.MtimeNs {
				he.Hash = k.Hash
			}
			entries = append(entries, he)
		})
		if err != nil {
			s.fail(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"entries": entries})
		return
	}
	entries := []vault.Entry{}
	if err := s.store.Walk(func(e vault.Entry) { entries = append(entries, e) }); err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": entries})
}

func (s *Server) getFile(w http.ResponseWriter, r *http.Request) {
	f, err := s.store.Read(r.URL.Query().Get("path"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if r.URL.Query().Get("meta") == "1" {
		// Version only; works for binary files too (needed to rename or
		// delete them).
		writeJSON(w, http.StatusOK, map[string]any{"path": f.Path, "version": f.Version})
		return
	}
	if !utf8.Valid(f.Content) {
		writeErr(w, http.StatusUnsupportedMediaType, "binary", "not a text file")
		return
	}
	writeJSON(w, http.StatusOK, toDTO(f))
}

type saveReq struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Base    string `json:"base"` // content hash the edit is based on; "" creates a new file
}

func (s *Server) putFile(w http.ResponseWriter, r *http.Request) {
	var req saveReq
	if !decode(w, r, &req) {
		return
	}
	f, err := s.store.Save(req.Path, req.Base, []byte(req.Content))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": f.Path, "version": f.Version})
}

type deleteReq struct {
	Path string `json:"path"`
	Base string `json:"base"`
}

func (s *Server) deleteFile(w http.ResponseWriter, r *http.Request) {
	var req deleteReq
	if !decode(w, r, &req) {
		return
	}
	if err := s.store.Delete(req.Path, req.Base); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type renameReq struct {
	From string `json:"from"`
	To   string `json:"to"`
	Base string `json:"base"`
}

func (s *Server) rename(w http.ResponseWriter, r *http.Request) {
	var req renameReq
	if !decode(w, r, &req) {
		return
	}
	// A folder has no version; it moves with whatever it holds.
	if e, err := s.store.Stat(req.From); err == nil && e.Dir {
		to, err := s.store.RenameDir(req.From, req.To)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"path": to, "dir": true})
		return
	}
	f, err := s.store.Rename(req.From, req.To, req.Base)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": f.Path, "version": f.Version})
}

// deleteFolder removes a folder if it still holds as many entries as the
// user was shown when confirming.
func (s *Server) deleteFolder(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path    string `json:"path"`
		Entries int    `json:"entries"`
	}
	if !decode(w, r, &req) {
		return
	}
	if err := s.store.RemoveDir(req.Path, req.Entries); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) mkdir(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if !decode(w, r, &req) {
		return
	}
	if err := s.store.Mkdir(req.Path); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// pushState answers what is known about one note's way to the cloud. A
// client asks when it opens a note; changes arrive over the event stream.
func (s *Server) pushState(w http.ResponseWriter, r *http.Request) {
	if s.push != nil {
		if st, ok := s.push.StateOf(r.URL.Query().Get("path")); ok {
			writeJSON(w, http.StatusOK, st)
			return
		}
	}
	writeJSON(w, http.StatusOK, push.State{})
}

// events streams change notifications as Server-Sent Events.
func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "internal", "streaming unsupported")
		return
	}
	ch := s.hub.subscribe()
	if ch == nil {
		writeErr(w, http.StatusServiceUnavailable, "busy", "too many open event streams")
		return
	}
	defer s.hub.unsubscribe(ch)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	fmt.Fprint(w, "event: hello\ndata: {}\n\n")
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	// A stream stays open for hours. Its session may end meanwhile (signed
	// out everywhere, ended from the server): the stream ends with it, and
	// the page's next request gets the 401 that sends it to sign-in.
	id, _ := r.Context().Value(sessionKey{}).(string)
	check := time.NewTicker(s.sessionCheck)
	defer check.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-check.C:
			if id == "" || s.auth.Alive(id) {
				continue
			}
			fmt.Fprint(w, "event: session-ended\ndata: {}\n\n")
			fl.Flush()
			return
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
		case msg, ok := <-ch:
			if !ok {
				return // too slow; the client reconnects and resyncs
			}
			w.Write(msg)
		}
		fl.Flush()
	}
}

// --- hub -------------------------------------------------------------------

type hub struct {
	mu   sync.Mutex
	subs map[chan []byte]struct{}
}

func newHub() *hub { return &hub{subs: map[chan []byte]struct{}{}} }

func (h *hub) subscribe() chan []byte {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.subs) >= maxStreams {
		return nil
	}
	ch := make(chan []byte, 256)
	h.subs[ch] = struct{}{}
	return ch
}

func (h *hub) unsubscribe(ch chan []byte) {
	h.mu.Lock()
	if _, ok := h.subs[ch]; ok {
		delete(h.subs, ch)
		close(ch)
	}
	h.mu.Unlock()
}

func (h *hub) publish(event string, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	msg := []byte("event: " + event + "\ndata: " + string(data) + "\n\n")
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- msg:
		default:
			// A subscriber that cannot keep up is dropped rather
			// than silently missing events.
			delete(h.subs, ch)
			close(ch)
		}
	}
}
