// Package auth decides who may use the server: credentials, sessions,
// rate limiting. It knows nothing about HTTP beyond cookie names.
//
// Ways in, any of which may be configured:
//   - a password (Argon2id hash) together with a TOTP code;
//   - a Google account whose verified e-mail is the single allowed one
//     (see oidc.go);
//   - a development token, for local work and tests only.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// CookieName is the session cookie. SecureCookieName is used over HTTPS:
// the __Host- prefix makes browsers refuse it unless it is Secure, has
// Path=/ and no Domain, so another host of the same domain cannot set it.
const (
	CookieName       = "svitok_session"
	SecureCookieName = "__Host-svitok_session"
)

// Options configure a Manager.
type Options struct {
	DevToken     string           // development login; empty disables it
	PasswordHash string           // Argon2id PHC string; empty disables password login
	TOTPSecret   string           // base32; required with PasswordHash
	AllowedEmail string           // the Google account allowed in; only used to notice that it changed
	StateDir     string           // where sessions are kept; empty keeps them in memory only
	Idle         time.Duration    // a session ends this long after its last use; default 7 days
	Log          *slog.Logger     // nil: no log
	Clock        func() time.Time // nil: time.Now; for tests
}

// DefaultIdle is how long a session lives after its last use.
const DefaultIdle = 7 * 24 * time.Hour

// Session is one signed-in browser.
type Session struct {
	Created time.Time `json:"created"`
	// LastSeen is the last time the session was extended, which is at most
	// extendEvery after its last use. The session ends Idle after it.
	LastSeen   time.Time `json:"lastSeen"`
	Method     string    `json:"method"`               // password, google, dev
	Agent      string    `json:"agent"`                // browser's User-Agent at sign-in, for display
	Client     string    `json:"client,omitempty"`     // address the sign-in came from
	LastClient string    `json:"lastClient,omitempty"` // address of the use that last extended it
}

// state is what survives a restart.
type state struct {
	Sessions map[string]*Session `json:"sessions"` // key: hex SHA-256 of the session id
	TOTPStep uint64              `json:"totpStep"` // last accepted time step (codes are single-use)
	// Creds is a fingerprint of the configured credentials. When they
	// change (a new password, TOTP secret, allowed account), every session
	// started under the old ones ends.
	Creds string `json:"creds,omitempty"`
}

// Manager checks credentials and tracks sessions.
type Manager struct {
	opt     Options
	hash    *argonHash
	totpKey []byte
	now     func() time.Time
	limiter *limiter
	hashing sync.Mutex // one Argon2 computation at a time
	mu      sync.Mutex
	st      state
	log     *slog.Logger
	saves   int // how many times the state was written; for tests

	// The revocation file (RevokeAll) as last read: sessions created up to
	// revokedBefore are over. Only `vaultd sessions revoke-all` writes it.
	revokedBefore time.Time
	revInfo       os.FileInfo
	revStatFailed bool // the file could not be checked, and sessions were ended for it

	// unsaved: the last write of the state failed. It is tried again at
	// every use, so that an ended session does not come back at a restart.
	unsaved bool
}

// New validates the options and loads saved sessions.
func New(opt Options) (*Manager, error) {
	if opt.Idle <= 0 {
		opt.Idle = DefaultIdle
	}
	log := opt.Log
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	clock := opt.Clock
	if clock == nil {
		clock = time.Now
	}
	m := &Manager{opt: opt, now: clock, limiter: newLimiter(), st: state{Sessions: map[string]*Session{}}, log: log}
	if opt.PasswordHash != "" {
		var err error
		if m.hash, err = parseHash(opt.PasswordHash); err != nil {
			return nil, fmt.Errorf("password hash: %w", err)
		}
		if opt.TOTPSecret == "" {
			return nil, errors.New("password login requires a TOTP secret")
		}
		if m.totpKey, err = decodeTOTPSecret(opt.TOTPSecret); err != nil {
			return nil, err
		}
	}
	if opt.StateDir != "" {
		if err := os.MkdirAll(opt.StateDir, 0o700); err != nil {
			return nil, err
		}
		data, err := os.ReadFile(m.statePath())
		switch {
		case err == nil:
			if err := json.Unmarshal(data, &m.st); err != nil {
				return nil, fmt.Errorf("%s: %w", m.statePath(), err)
			}
			if m.st.Sessions == nil {
				m.st.Sessions = map[string]*Session{}
			}
		case !errors.Is(err, os.ErrNotExist):
			return nil, err
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	changed := false
	if fp := credsFingerprint(opt); m.st.Creds != fp {
		// A state file from before fingerprints were kept has none: adopt
		// the current credentials rather than end every session on upgrade.
		if m.st.Creds != "" && len(m.st.Sessions) > 0 {
			m.log.Info("the credentials changed: every session ends", "sessions", len(m.st.Sessions))
			m.st.Sessions = map[string]*Session{}
		}
		m.st.Creds, changed = fp, true
	}
	if m.refreshRevocation() {
		changed = false // saved already
	}
	if changed {
		m.save()
	}
	return m, nil
}

// credsFingerprint identifies the configured credentials without
// revealing them.
func credsFingerprint(opt Options) string {
	h := sha256.New()
	for _, v := range []string{"svitok credentials v1", opt.PasswordHash, opt.TOTPSecret, opt.AllowedEmail, opt.DevToken} {
		fmt.Fprintf(h, "%d:%s\n", len(v), v)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// NewDev returns an in-memory Manager that accepts only a development token.
func NewDev(token string) *Manager {
	m, _ := New(Options{DevToken: token})
	return m
}

// Methods reports which ways of signing in are configured.
func (m *Manager) Methods() (password, dev bool) { return m.hash != nil, m.opt.DevToken != "" }

func (m *Manager) statePath() string { return filepath.Join(m.opt.StateDir, sessionsFile) }

// save writes the state atomically. Called with mu held.
func (m *Manager) save() {
	m.saves++
	if m.opt.StateDir == "" {
		return
	}
	data, err := json.Marshal(&m.st)
	if err != nil {
		return
	}
	tmp := m.statePath() + ".tmp"
	err = os.WriteFile(tmp, data, 0o600)
	if err == nil {
		err = os.Rename(tmp, m.statePath())
	}
	m.unsaved = err != nil
	if err != nil {
		m.log.Error("cannot save the sessions; ended sessions would come back at a restart", "err", err)
	}
}

// DevTokenValid reports whether got is the development token.
func (m *Manager) DevTokenValid(got string) bool {
	return m.opt.DevToken != "" && subtle.ConstantTimeCompare([]byte(got), []byte(m.opt.DevToken)) == 1
}

// Result of a sign-in attempt.
type Result int

const (
	Denied  Result = iota // wrong credentials
	Limited               // too many failures; nothing was checked
	Granted
)

// CheckDevToken checks a development-token login from client.
func (m *Manager) CheckDevToken(token, client string) Result {
	now := m.now()
	if m.limiter.blocked(client, now) {
		return Limited
	}
	if !m.DevTokenValid(token) {
		m.limiter.fail(client, now)
		return Denied
	}
	return Granted
}

// CheckPassword checks a password together with a TOTP code. Both are
// always evaluated, and the answer does not say which one was wrong. A code
// is accepted once: the same or an older time step is refused afterwards.
func (m *Manager) CheckPassword(password, code, client string) Result {
	if m.hash == nil {
		return Denied
	}
	now := m.now()
	if m.limiter.blocked(client, now) {
		return Limited
	}
	m.hashing.Lock()
	passOK := len(password) <= 1024 && m.hash.verify(password)
	m.hashing.Unlock()
	step, codeOK := totpMatch(m.totpKey, code, now)

	m.mu.Lock()
	fresh := step > m.st.TOTPStep
	if passOK && codeOK && fresh {
		m.st.TOTPStep = step
		m.save()
	}
	m.mu.Unlock()
	if !(passOK && codeOK && fresh) {
		m.limiter.fail(client, now)
		return Denied
	}
	return Granted
}

// Blocked reports whether client has to wait before another sign-in
// attempt, and Fail records a failed one; for sign-in paths that check
// their credentials elsewhere (Google).
func (m *Manager) Blocked(client string) bool { return m.limiter.blocked(client, m.now()) }

// Fail records a failed sign-in attempt by client.
func (m *Manager) Fail(client string) { m.limiter.fail(client, m.now()) }

func keyOf(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:])
}

// extendEvery is how often a session in use is extended, which writes
// the state file and sends the cookie again: at most once an hour, so that
// requests do not each cost a write.
func (m *Manager) extendEvery() time.Duration { return min(time.Hour, m.opt.Idle/24) }

func (m *Manager) expired(s *Session, now time.Time) bool {
	return now.Sub(s.LastSeen) > m.opt.Idle || !s.Created.After(m.revokedBefore)
}

// prune drops sessions that are over. Called with mu held; reports whether
// any was dropped.
func (m *Manager) prune(now time.Time) bool {
	n := len(m.st.Sessions)
	for k, s := range m.st.Sessions {
		if m.expired(s, now) {
			delete(m.st.Sessions, k)
		}
	}
	return len(m.st.Sessions) != n
}

// refreshRevocation reads the revocation file if it changed since it was
// last read, and ends the sessions it names. Called with mu held; reports
// whether the state was saved.
//
// A file that exists but cannot be read or understood ends every session
// started before it was written: it was written to end sessions, and
// failing to read it must not leave them alive. New sign-ins still work.
func (m *Manager) refreshRevocation() bool {
	if m.opt.StateDir == "" {
		return false
	}
	path := filepath.Join(m.opt.StateDir, revokedFile)
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			m.revStatFailed = false
			return false
		}
		// Once per failure, not at every request: sessions up to now end,
		// later sign-ins stay.
		if m.revStatFailed {
			return false
		}
		m.revStatFailed = true
		m.log.Error("cannot check the revocation file; ending every session started until now", "path", path, "err", err)
		return m.revoke(m.now())
	}
	m.revStatFailed = false
	if m.revInfo != nil && os.SameFile(info, m.revInfo) && info.ModTime().Equal(m.revInfo.ModTime()) && info.Size() == m.revInfo.Size() {
		return false
	}
	m.revInfo = info
	before, err := readRevocation(path)
	if err != nil {
		// Up to when the file was written, not up to now: the same damaged
		// file then ends the same sessions after every restart, and new
		// sign-ins stay.
		m.log.Error("cannot read the revocation file; ending every session started before it was written", "path", path, "err", err)
		before = info.ModTime()
	}
	return m.revoke(before)
}

// revoke ends every session created up to before. Called with mu held.
func (m *Manager) revoke(before time.Time) bool {
	if !before.After(m.revokedBefore) {
		return false
	}
	m.revokedBefore = before
	if m.prune(m.now()) {
		m.log.Info("sessions ended from the server")
		m.save()
		return true
	}
	return false
}

// NewSession starts a session and returns its id (the cookie value). Only
// a hash of the id is stored.
func (m *Manager) NewSession(method, agent string) (string, error) {
	return m.NewClientSession(method, agent, "")
}

// NewClientSession is NewSession that also records the client's address.
func (m *Manager) NewClientSession(method, agent, client string) (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	id := base64.RawURLEncoding.EncodeToString(buf)
	if len(agent) > 200 {
		agent = agent[:200]
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.refreshRevocation()
	now := m.now()
	if !now.After(m.revokedBefore) {
		now = m.revokedBefore.Add(time.Nanosecond) // a clock that went back must not revoke a new session
	}
	m.prune(now)
	m.st.Sessions[keyOf(id)] = &Session{Created: now, LastSeen: now, Method: method, Agent: agent, Client: client, LastClient: client}
	m.save()
	return id, nil
}

// Valid reports whether id is a live session, and marks it as used.
func (m *Manager) Valid(id string) bool {
	ok, _ := m.Use(id, "")
	return ok
}

// Use reports whether id is a live session and marks it as used: the
// session then ends Idle after now. To keep requests from each writing the
// state file, the end is moved at most every extendEvery; extended says
// that it was moved now, and the cookie should be sent again with the
// new lifetime.
func (m *Manager) Use(id, client string) (ok, extended bool) {
	if id == "" {
		return false, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.refreshRevocation()
	if m.unsaved {
		m.save()
	}
	k := keyOf(id)
	s, ok := m.st.Sessions[k]
	if !ok {
		return false, false
	}
	now := m.now()
	if m.expired(s, now) {
		delete(m.st.Sessions, k)
		m.save()
		return false, false
	}
	if now.Sub(s.LastSeen) < m.extendEvery() {
		return true, false
	}
	s.LastSeen = now
	if client != "" {
		s.LastClient = client
	}
	m.save()
	return true, true
}

// Alive reports whether id is a live session without counting it as a
// use: for a connection that stays open, which is a use when it is opened
// and not for as long as it lasts.
func (m *Manager) Alive(id string) bool {
	if id == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.refreshRevocation()
	s, ok := m.st.Sessions[keyOf(id)]
	return ok && !m.expired(s, m.now())
}

// Idle is how long a session lives after its last use, for the cookie.
func (m *Manager) Idle() time.Duration { return m.opt.Idle }

// Logout ends one session.
func (m *Manager) Logout(id string) {
	m.mu.Lock()
	delete(m.st.Sessions, keyOf(id))
	m.save()
	m.mu.Unlock()
}

// LogoutAll ends every session and returns how many there were.
func (m *Manager) LogoutAll() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.refreshRevocation()
	m.prune(m.now())
	n := len(m.st.Sessions)
	m.st.Sessions = map[string]*Session{}
	m.save()
	return n
}

// Count returns the number of live sessions.
func (m *Manager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.refreshRevocation()
	now := m.now()
	n := 0
	for _, s := range m.st.Sessions {
		if !m.expired(s, now) {
			n++
		}
	}
	return n
}
