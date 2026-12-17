package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/ypeskov/svitok/internal/auth"
)

// contentPolicy is the Content-Security-Policy of every page and API
// response. Scripts only from this origin; images only from this origin, so
// a note cannot make the browser contact a third party; styles may be
// inline because the editor component injects its style sheet at run time.
const contentPolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob:; media-src 'self'; font-src 'self'; connect-src 'self'; " +
	"object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()")
		h.Set("X-Robots-Tag", "noindex, nofollow")
		if s.secure {
			h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		next.ServeHTTP(w, r)
	})
}

// --- session ---------------------------------------------------------------

// clientAddr is the address a sign-in attempt is attributed to. The server
// only ever listens on loopback, so a direct peer is the reverse proxy and
// the last X-Forwarded-For entry is what the proxy saw.
func clientAddr(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			if last := strings.TrimSpace(parts[len(parts)-1]); net.ParseIP(last) != nil {
				return last
			}
		}
	}
	return host
}

func (s *Server) setSession(w http.ResponseWriter, r *http.Request, method string) bool {
	id, err := s.auth.NewClientSession(method, r.UserAgent(), clientAddr(r))
	if err != nil {
		s.log.Error("cannot create session", "err", err)
		return false
	}
	s.sendSessionCookie(w, id)
	s.log.Info("signed in", "method", method, "client", clientAddr(r))
	return true
}

// sendSessionCookie sets the session cookie to live as long as the session
// does from now: at sign-in, and again whenever the session is extended,
// so that the browser does not drop a cookie the server still accepts.
func (s *Server) sendSessionCookie(w http.ResponseWriter, id string) {
	idle := s.auth.Idle()
	http.SetCookie(w, &http.Cookie{
		Name: s.cookieName(), Value: id, Path: "/",
		HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteStrictMode,
		MaxAge: int(idle / time.Second), Expires: time.Now().Add(idle).UTC(),
	})
}

func (s *Server) clearSession(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: s.cookieName(), Path: "/", MaxAge: -1, HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteStrictMode})
}

func (s *Server) session(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"authenticated": true, "sessions": s.auth.Count(), "push": s.push != nil})
}

// methods tells the sign-in page which forms to show.
func (s *Server) methods(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	password, dev := s.auth.Methods()
	writeJSON(w, http.StatusOK, map[string]bool{"password": password, "google": s.google != nil, "dev": dev})
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.sameOrigin(r) || r.Header.Get(csrfHeader) != csrfValue {
		writeErr(w, http.StatusForbidden, "forbidden", "cross-site request refused")
		return
	}
	var req struct {
		Token    string `json:"token"`    // development token
		Password string `json:"password"` // or password together with
		Code     string `json:"code"`     // a TOTP code
	}
	if !decode(w, r, &req) {
		return
	}
	client := clientAddr(r)
	method, result := "password", auth.Denied
	if req.Token != "" {
		method, result = "dev", s.auth.CheckDevToken(req.Token, client)
	} else {
		result = s.auth.CheckPassword(req.Password, req.Code, client)
	}
	switch result {
	case auth.Limited:
		s.log.Warn("sign-in rate limited", "client", client)
		writeErr(w, http.StatusTooManyRequests, "rate_limited", "too many attempts, try again later")
	case auth.Denied:
		s.log.Warn("sign-in failed", "method", method, "client", client)
		writeErr(w, http.StatusUnauthorized, "unauthorized", "wrong credentials")
	default:
		if !s.setSession(w, r, method) {
			writeErr(w, http.StatusInternalServerError, "internal", "internal error")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.sameOrigin(r) || r.Header.Get(csrfHeader) != csrfValue {
		writeErr(w, http.StatusForbidden, "forbidden", "cross-site request refused")
		return
	}
	if id := s.sessionID(r); id != "" {
		s.auth.Logout(id)
	}
	s.clearSession(w)
	w.WriteHeader(http.StatusNoContent)
}

// logoutAll ends every session, this one included.
func (s *Server) logoutAll(w http.ResponseWriter, r *http.Request) {
	n := s.auth.LogoutAll()
	s.log.Info("signed out everywhere", "sessions", n, "client", clientAddr(r))
	s.clearSession(w)
	w.WriteHeader(http.StatusNoContent)
}

// --- Google sign-in ----------------------------------------------------------

const flowCookie = "svitok_oauth"

func (s *Server) flowCookieName() string {
	if s.secure {
		return "__Host-" + flowCookie
	}
	return flowCookie
}

func (s *Server) googleStart(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.google == nil {
		http.NotFound(w, r)
		return
	}
	target, flow, err := s.google.Begin()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	data, _ := json.Marshal(flow)
	// Lax, not Strict: the cookie must come back on the redirect from Google.
	http.SetCookie(w, &http.Cookie{
		Name: s.flowCookieName(), Value: base64.RawURLEncoding.EncodeToString(data), Path: "/",
		HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteLaxMode, MaxAge: 600,
	})
	http.Redirect(w, r, target, http.StatusFound)
}

func (s *Server) googleCallback(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.google == nil {
		http.NotFound(w, r)
		return
	}
	// The attempt's cookie is single-use, whatever happens next.
	http.SetCookie(w, &http.Cookie{Name: s.flowCookieName(), Path: "/", MaxAge: -1, HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteLaxMode})
	fail := func(reason string, err error) {
		s.log.Warn("Google sign-in failed", "reason", reason, "err", err, "client", clientAddr(r))
		http.Redirect(w, r, "/?signin="+reason, http.StatusFound)
	}
	client := clientAddr(r)
	if s.auth.Blocked(client) {
		fail("limited", nil)
		return
	}
	var flow auth.Flow
	if c, err := r.Cookie(s.flowCookieName()); err == nil {
		if data, err := base64.RawURLEncoding.DecodeString(c.Value); err == nil {
			json.Unmarshal(data, &flow)
		}
	}
	q := r.URL.Query()
	if q.Get("error") != "" {
		fail("cancelled", errors.New(q.Get("error")))
		return
	}
	if err := s.google.Finish(r.Context(), flow, q.Get("state"), q.Get("code")); err != nil {
		s.auth.Fail(client)
		if errors.Is(err, auth.ErrNotAllowed) {
			fail("denied", err)
		} else {
			fail("failed", err)
		}
		return
	}
	if !s.setSession(w, r, "google") {
		fail("failed", nil)
		return
	}
	http.Redirect(w, r, "/", http.StatusFound)
}

// --- search ----------------------------------------------------------------

type snippetDTO struct {
	Line int    `json:"line"`
	Text string `json:"text"`
}

type hitDTO struct {
	Path      string       `json:"path"`
	NameMatch bool         `json:"nameMatch"`
	Count     int          `json:"count"`
	Snippets  []snippetDTO `json:"snippets"`
}

func (s *Server) searchText(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if len(q) > 200 {
		writeErr(w, http.StatusBadRequest, "bad_request", "query too long")
		return
	}
	hits, err := s.search.Search(q)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := make([]hitDTO, 0, len(hits))
	for _, h := range hits {
		d := hitDTO{Path: h.Path, NameMatch: h.NameMatch, Count: h.Count, Snippets: []snippetDTO{}}
		for _, sn := range h.Snippets {
			d.Snippets = append(d.Snippets, snippetDTO{Line: sn.Line, Text: sn.Text})
		}
		out = append(out, d)
	}
	writeJSON(w, http.StatusOK, map[string]any{"hits": out})
}

type backlinkDTO struct {
	Path   string `json:"path"`
	Target string `json:"target"`
	Line   int    `json:"line"`
	Text   string `json:"text"`
}

func (s *Server) backlinks(w http.ResponseWriter, r *http.Request) {
	links, err := s.search.Backlinks(r.URL.Query().Get("path"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := make([]backlinkDTO, 0, len(links))
	for _, b := range links {
		out = append(out, backlinkDTO{Path: b.Path, Target: b.Target, Line: b.Line, Text: b.Text})
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": out})
}

type linksDTO struct {
	Path    string   `json:"path"`
	Targets []string `json:"targets"`
}

// links lists the wikilink targets of every note, for repairing links
// after a rename.
func (s *Server) links(w http.ResponseWriter, r *http.Request) {
	all, err := s.search.Links()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := make([]linksDTO, 0, len(all))
	for _, l := range all {
		out = append(out, linksDTO{Path: l.Path, Targets: l.Targets})
	}
	writeJSON(w, http.StatusOK, map[string]any{"notes": out})
}

// --- attachments -----------------------------------------------------------

// inlineTypes are the attachment types a browser may display. Everything
// else is offered as a download with a generic type.
var inlineTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav",
	".mp4": "video/mp4", ".webm": "video/webm",
}

// raw serves a file's bytes, for images in notes and for downloads.
func (s *Server) raw(w http.ResponseWriter, r *http.Request) {
	f, err := s.store.Read(r.URL.Query().Get("path"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	name := path.Base(f.Path)
	ctype, inline := inlineTypes[strings.ToLower(path.Ext(name))]
	disposition := "inline"
	if !inline || r.URL.Query().Get("download") == "1" {
		ctype, disposition = "application/octet-stream", "attachment"
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": name}))
	// A file from the vault never gets to run script or load anything, even
	// if it is an SVG or is opened directly in a tab.
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'")
	h.Set("ETag", `"`+f.Version.Hash+`"`)
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(f.Content))
}

// --- frontend --------------------------------------------------------------

// serveStatic serves the built frontend. Any path that is not a file gets
// index.html, so that note addresses work as page addresses.
func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	if s.static == nil {
		http.NotFound(w, r)
		return
	}
	if !safeMethod(r.Method) {
		writeErr(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if strings.HasPrefix(name, "api/") {
		writeErr(w, http.StatusNotFound, "not_found", "no such endpoint")
		return
	}
	if st, err := fs.Stat(s.static, name); name == "" || err != nil || st.IsDir() {
		name = "index.html"
	}
	if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable") // file names carry a content hash
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	if name == "index.html" && s.index != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(s.index))
		return
	}
	http.ServeFileFS(w, r, s.static, name)
}
