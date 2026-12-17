package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// OIDCConfig describes sign-in with Google (OpenID Connect, authorization
// code flow with PKCE). The endpoint fields exist for tests; empty means
// Google's.
type OIDCConfig struct {
	ClientID     string
	ClientSecret string
	RedirectURL  string // https://<host>/auth/google/callback
	AllowedEmail string // the one account that may sign in
	AuthURL      string
	TokenURL     string
	Issuers      []string
	HTTPClient   *http.Client
}

// OIDC runs the sign-in flow.
type OIDC struct {
	cfg OIDCConfig
	now func() time.Time
}

// Flow is the per-attempt secret state, kept in a short-lived cookie
// between the redirect to Google and the callback.
type Flow struct {
	State    string `json:"s"`
	Nonce    string `json:"n"`
	Verifier string `json:"v"`
}

// ErrNotAllowed means Google vouched for somebody, but not for the owner.
var ErrNotAllowed = errors.New("account not allowed")

// NewOIDC validates the configuration.
func NewOIDC(cfg OIDCConfig) (*OIDC, error) {
	if cfg.ClientID == "" || cfg.ClientSecret == "" || cfg.RedirectURL == "" {
		return nil, errors.New("Google sign-in needs a client id, a client secret and a public URL")
	}
	if !strings.Contains(cfg.AllowedEmail, "@") {
		return nil, errors.New("Google sign-in needs the allowed e-mail address")
	}
	if cfg.AuthURL == "" {
		cfg.AuthURL = "https://accounts.google.com/o/oauth2/v2/auth"
	}
	if cfg.TokenURL == "" {
		cfg.TokenURL = "https://oauth2.googleapis.com/token"
	}
	if len(cfg.Issuers) == 0 {
		cfg.Issuers = []string{"https://accounts.google.com", "accounts.google.com"}
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	return &OIDC{cfg: cfg, now: time.Now}, nil
}

func randomString() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// Begin starts an attempt: the address to send the browser to, and the
// state to remember until it comes back.
func (o *OIDC) Begin() (string, Flow, error) {
	var f Flow
	var err error
	for _, p := range []*string{&f.State, &f.Nonce, &f.Verifier} {
		if *p, err = randomString(); err != nil {
			return "", f, err
		}
	}
	challenge := sha256.Sum256([]byte(f.Verifier))
	q := url.Values{
		"client_id":             {o.cfg.ClientID},
		"redirect_uri":          {o.cfg.RedirectURL},
		"response_type":         {"code"},
		"scope":                 {"openid email"},
		"state":                 {f.State},
		"nonce":                 {f.Nonce},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(challenge[:])},
		"code_challenge_method": {"S256"},
		"login_hint":            {o.cfg.AllowedEmail},
		"prompt":                {"select_account"},
	}
	return o.cfg.AuthURL + "?" + q.Encode(), f, nil
}

type idClaims struct {
	Iss           string `json:"iss"`
	Aud           string `json:"aud"`
	Exp           int64  `json:"exp"`
	Nonce         string `json:"nonce"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
}

// Finish completes an attempt. It returns nil only if Google says the
// browser belongs to the allowed, verified e-mail address.
//
// The ID token is received directly from Google's token endpoint over TLS,
// in exchange for a code bound to this attempt by PKCE and to this client
// by the client secret. As OpenID Connect Core 3.1.3.7 permits for that
// case, the TLS server check stands in for verifying the token's signature;
// its claims are all checked.
func (o *OIDC) Finish(ctx context.Context, f Flow, state, code string) error {
	if f.State == "" || subtle.ConstantTimeCompare([]byte(f.State), []byte(state)) != 1 {
		return errors.New("state mismatch")
	}
	if code == "" {
		return errors.New("no authorization code")
	}
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {o.cfg.RedirectURL},
		"client_id":     {o.cfg.ClientID},
		"client_secret": {o.cfg.ClientSecret},
		"code_verifier": {f.Verifier},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := o.cfg.HTTPClient.Do(req)
	if err != nil {
		return fmt.Errorf("token request: %w", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("token endpoint answered %d", res.StatusCode)
	}
	var tok struct {
		IDToken string `json:"id_token"`
	}
	if err := json.Unmarshal(body, &tok); err != nil || tok.IDToken == "" {
		return errors.New("no id_token in the token response")
	}
	parts := strings.Split(tok.IDToken, ".")
	if len(parts) != 3 {
		return errors.New("malformed id_token")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return errors.New("malformed id_token")
	}
	var c idClaims
	if err := json.Unmarshal(payload, &c); err != nil {
		return errors.New("malformed id_token claims")
	}
	issuerOK := false
	for _, iss := range o.cfg.Issuers {
		issuerOK = issuerOK || c.Iss == iss
	}
	switch {
	case !issuerOK:
		return errors.New("id_token from an unexpected issuer")
	case c.Aud != o.cfg.ClientID:
		return errors.New("id_token for another client")
	case o.now().Unix() >= c.Exp:
		return errors.New("id_token expired")
	case subtle.ConstantTimeCompare([]byte(c.Nonce), []byte(f.Nonce)) != 1:
		return errors.New("nonce mismatch")
	case !c.EmailVerified || !strings.EqualFold(c.Email, o.cfg.AllowedEmail):
		return ErrNotAllowed
	}
	return nil
}
