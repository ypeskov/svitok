package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testPassword = "correct horse battery staple"

func passwordManager(t *testing.T, dir string) (*Manager, []byte, *time.Time) {
	t.Helper()
	hash, err := HashPassword(testPassword)
	if err != nil {
		t.Fatal(err)
	}
	secret, _ := NewTOTPSecret()
	m, err := New(Options{PasswordHash: hash, TOTPSecret: secret, StateDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	m.now = func() time.Time { return now }
	key, _ := decodeTOTPSecret(secret)
	return m, key, &now
}

func codeAt(key []byte, at time.Time) string { return totpCode(key, uint64(at.Unix())/totpPeriod) }

func TestTOTPVectors(t *testing.T) {
	// RFC 6238 appendix B, SHA-1, truncated to 6 digits.
	key := []byte("12345678901234567890")
	for at, want := range map[int64]string{59: "287082", 1111111109: "081804", 1234567890: "005924", 2000000000: "279037"} {
		if got := totpCode(key, uint64(at)/30); got != want {
			t.Errorf("t=%d: got %s, want %s", at, got, want)
		}
	}
}

func TestPasswordHash(t *testing.T) {
	if _, err := HashPassword("short"); err == nil {
		t.Error("short password accepted")
	}
	a, _ := HashPassword(testPassword)
	b, _ := HashPassword(testPassword)
	if a == b || !strings.HasPrefix(a, "$argon2id$v=19$m=19456,t=2,p=1$") {
		t.Errorf("hash format or salt reuse: %s", a)
	}
	h, err := parseHash(a)
	if err != nil || !h.verify(testPassword) || h.verify(testPassword+"x") || h.verify("") {
		t.Error("verification")
	}
	for _, bad := range []string{"", "plain", "$argon2i$v=19$m=65536,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA", "$argon2id$v=19$m=99999999,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA"} {
		if _, err := parseHash(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if _, err := New(Options{PasswordHash: a}); err == nil {
		t.Error("password login without TOTP must be refused")
	}
}

func TestPasswordLogin(t *testing.T) {
	m, key, now := passwordManager(t, "")
	good := func() string { return codeAt(key, *now) }
	cases := []struct {
		name, pass, code string
		want             Result
	}{
		{"wrong password", "wrong password here", good(), Denied},
		{"wrong code", testPassword, "000000", Denied},
		{"empty code", testPassword, "", Denied},
		{"both wrong", "x", "1", Denied},
		{"both right", testPassword, good(), Granted},
	}
	for i, c := range cases {
		if got := m.CheckPassword(c.pass, c.code, "client-"+string(rune('a'+i))); got != c.want {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
	// A code works once, even with the right password.
	if m.CheckPassword(testPassword, good(), "c2") != Denied {
		t.Error("TOTP code replayed")
	}
	// The previous step is not accepted after a newer one was used either.
	*now = now.Add(30 * time.Second)
	if m.CheckPassword(testPassword, codeAt(key, now.Add(-30*time.Second)), "c3") != Denied {
		t.Error("older code accepted after a newer one")
	}
	if m.CheckPassword(testPassword, good(), "c4") != Granted {
		t.Error("next code refused")
	}
	// One step of clock drift is tolerated.
	*now = now.Add(5 * time.Minute)
	if m.CheckPassword(testPassword, codeAt(key, now.Add(30*time.Second)), "c5") != Granted {
		t.Error("drift of one step refused")
	}
	if m.CheckPassword(testPassword, codeAt(key, now.Add(5*time.Minute)), "c6") != Denied {
		t.Error("far-future code accepted")
	}
}

func TestRateLimit(t *testing.T) {
	m, key, now := passwordManager(t, "")
	for i := range clientBurst {
		if m.CheckPassword("wrong", "000000", "1.2.3.4") != Denied {
			t.Fatalf("attempt %d", i)
		}
	}
	// Blocked: even the right credentials are not looked at.
	if m.CheckPassword(testPassword, codeAt(key, *now), "1.2.3.4") != Limited {
		t.Fatal("must be limited")
	}
	// Another client is not affected by one noisy address.
	if m.CheckPassword(testPassword, codeAt(key, *now), "5.6.7.8") != Granted {
		t.Fatal("other client blocked")
	}
	*now = now.Add(clientRefill + time.Second)
	if m.CheckPassword(testPassword, codeAt(key, *now), "1.2.3.4") != Granted {
		t.Fatal("must be allowed again after the refill period")
	}
	// Many addresses together hit the global limit.
	for i := range globalBurst + 5 {
		m.CheckPassword("wrong", "000000", "attacker-"+string(rune(1000+i)))
	}
	if m.CheckPassword(testPassword, codeAt(key, *now), "fresh-address") != Limited {
		t.Fatal("global limit missing")
	}
}

func TestSessions(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	id, err := m.NewSession("password", "Browser/1.0")
	if err != nil || len(id) < 40 {
		t.Fatal(err)
	}
	if !m.Valid(id) || m.Valid("") || m.Valid(id+"x") {
		t.Fatal("validation")
	}
	// The id itself is never written to disk, and the file is private.
	data, _ := os.ReadFile(filepath.Join(dir, "sessions.json"))
	if strings.Contains(string(data), id) || !strings.Contains(string(data), keyOf(id)) {
		t.Fatal("state file must hold only the hash of the id")
	}
	if st, _ := os.Stat(filepath.Join(dir, "sessions.json")); st.Mode().Perm() != 0o600 {
		t.Fatalf("state file mode %v", st.Mode().Perm())
	}

	// Sessions survive a restart.
	m2, err := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	m2.now = m.now
	if !m2.Valid(id) {
		t.Fatal("session lost on restart")
	}

	// Idle timeout: use extends, silence ends.
	*now = now.Add(6 * 24 * time.Hour)
	if !m.Valid(id) {
		t.Fatal("must survive 6 idle days")
	}
	*now = now.Add(6 * 24 * time.Hour)
	if !m.Valid(id) {
		t.Fatal("use must extend the idle period")
	}
	*now = now.Add(8 * 24 * time.Hour)
	if m.Valid(id) {
		t.Fatal("must end after 8 idle days")
	}

	// No limit counted from sign-in: a session in use lives on (owner's
	// decision, 2026-11: the 30-day cap is gone).
	id2, _ := m.NewSession("password", "")
	for range 31 {
		*now = now.Add(24 * time.Hour)
		m.Valid(id2)
	}
	if !m.Valid(id2) {
		t.Fatal("a session used every day must not end 30 days after sign-in")
	}
	m.Logout(id2) // out of the way of the counts below

	a, _ := m.NewSession("google", "")
	b, _ := m.NewSession("password", "")
	m.Logout(a)
	if m.Valid(a) || !m.Valid(b) {
		t.Fatal("logout")
	}
	c, _ := m.NewSession("password", "")
	if n := m.LogoutAll(); n != 2 || m.Valid(b) || m.Valid(c) || m.Count() != 0 {
		t.Fatalf("logout everywhere: %d", n)
	}
	// And that survives a restart too.
	m3, _ := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	m3.now = m.now
	if m3.Valid(b) || m3.Valid(c) {
		t.Fatal("sessions came back after logout everywhere")
	}
}

func TestTOTPReplayAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	m, key, now := passwordManager(t, dir)
	code := codeAt(key, *now)
	if m.CheckPassword(testPassword, code, "a") != Granted {
		t.Fatal("login")
	}
	m2, _ := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	m2.now = m.now
	if m2.CheckPassword(testPassword, code, "b") != Denied {
		t.Fatal("code replayed after a restart")
	}
}

func TestDevToken(t *testing.T) {
	m := NewDev("development-token-0123456789")
	if m.CheckDevToken("nope", "a") != Denied || m.CheckDevToken("development-token-0123456789", "a") != Granted {
		t.Fatal("dev token")
	}
	if m.CheckPassword("anything", "000000", "a") != Denied {
		t.Fatal("password login must be off")
	}
	if NewDev("").DevTokenValid("") {
		t.Fatal("empty token must never match")
	}
}

// --- Google sign-in against a fake provider -----------------------------------

type fakeGoogle struct {
	claims   map[string]any
	status   int
	gotForm  url.Values
	lastCode string
}

func (g *fakeGoogle) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.ParseForm()
	g.gotForm = r.PostForm
	if g.status != 0 {
		w.WriteHeader(g.status)
		return
	}
	payload, _ := json.Marshal(g.claims)
	token := "e30." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
	json.NewEncoder(w).Encode(map[string]string{"id_token": token, "access_token": "x"})
}

func TestOIDC(t *testing.T) {
	g := &fakeGoogle{}
	ts := httptest.NewServer(g)
	defer ts.Close()
	o, err := NewOIDC(OIDCConfig{
		ClientID: "client-1", ClientSecret: "secret-1", RedirectURL: "https://vault.example/auth/google/callback",
		AllowedEmail: "Owner@Example.com", TokenURL: ts.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	o.now = func() time.Time { return now }

	redirect, flow, err := o.Begin()
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(redirect)
	q := u.Query()
	if u.Host != "accounts.google.com" || q.Get("state") != flow.State || q.Get("nonce") != flow.Nonce ||
		q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || strings.Contains(redirect, flow.Verifier) ||
		q.Get("scope") != "openid email" || q.Get("redirect_uri") != "https://vault.example/auth/google/callback" {
		t.Fatalf("authorization request: %s", redirect)
	}
	_, flow2, _ := o.Begin()
	if flow2.State == flow.State || flow2.Nonce == flow.Nonce || flow2.Verifier == flow.Verifier {
		t.Fatal("flows must not share secrets")
	}

	good := func() map[string]any {
		return map[string]any{
			"iss": "https://accounts.google.com", "aud": "client-1", "exp": now.Unix() + 600,
			"nonce": flow.Nonce, "email": "owner@example.com", "email_verified": true,
		}
	}
	g.claims = good()
	if err := o.Finish(context.Background(), flow, flow.State, "code-1"); err != nil {
		t.Fatalf("valid sign-in refused: %v", err)
	}
	if g.gotForm.Get("code_verifier") != flow.Verifier || g.gotForm.Get("client_secret") != "secret-1" || g.gotForm.Get("code") != "code-1" {
		t.Errorf("token request: %v", g.gotForm)
	}

	bad := map[string]func(c map[string]any){
		"another account":   func(c map[string]any) { c["email"] = "stranger@example.com" },
		"lookalike account": func(c map[string]any) { c["email"] = "owner@example.com.evil.test" },
		"unverified e-mail": func(c map[string]any) { c["email_verified"] = false },
		"missing e-mail":    func(c map[string]any) { delete(c, "email") },
		"another client":    func(c map[string]any) { c["aud"] = "client-2" },
		"another issuer":    func(c map[string]any) { c["iss"] = "https://accounts.evil.test" },
		"expired":           func(c map[string]any) { c["exp"] = now.Unix() - 1 },
		"wrong nonce":       func(c map[string]any) { c["nonce"] = "other" },
	}
	for name, mutate := range bad {
		g.claims = good()
		mutate(g.claims)
		err := o.Finish(context.Background(), flow, flow.State, "code")
		if err == nil {
			t.Errorf("%s: accepted", name)
		}
		if strings.Contains(name, "account") || strings.Contains(name, "e-mail") {
			if !errors.Is(err, ErrNotAllowed) {
				t.Errorf("%s: want ErrNotAllowed, got %v", name, err)
			}
		}
	}

	g.claims = good()
	if o.Finish(context.Background(), flow, "forged-state", "code") == nil {
		t.Error("forged state accepted")
	}
	if o.Finish(context.Background(), Flow{}, "", "code") == nil {
		t.Error("empty flow accepted")
	}
	if o.Finish(context.Background(), flow, flow.State, "") == nil {
		t.Error("missing code accepted")
	}
	g.status = http.StatusBadRequest
	if o.Finish(context.Background(), flow, flow.State, "code") == nil {
		t.Error("token endpoint error ignored")
	}

	for _, cfg := range []OIDCConfig{
		{ClientID: "a", ClientSecret: "b", RedirectURL: "c"},
		{ClientID: "a", AllowedEmail: "x@y", RedirectURL: "c"},
	} {
		if _, err := NewOIDC(cfg); err == nil {
			t.Errorf("incomplete configuration accepted: %+v", cfg)
		}
	}
}
