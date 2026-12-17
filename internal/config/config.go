// Package config reads the configuration from the environment and,
// optionally, from a settings file in the format of a systemd
// EnvironmentFile (see envfile.go). The settings themselves are described
// in fields.go.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Config is the runtime configuration.
type Config struct {
	VaultRoot string        // VAULT_ROOT: the vault directory (required)
	SafetyDir string        // VAULT_SAFETY_DIR: displaced versions, outside the vault, same filesystem (required)
	StateDir  string        // VAULT_STATE_DIR: sessions; outside the vault (required except with the dev token)
	Excluded  []string      // VAULT_EXCLUDE: comma- or newline-separated paths; unset means the defaults
	Listen    string        // LISTEN_ADDR: default 127.0.0.1:3000; loopback only
	ReadOnly  bool          // VAULT_READ_ONLY=1: serve the vault but refuse every change
	PublicURL string        // VAULT_PUBLIC_URL: https://host the reverse proxy publishes this server under
	Rescan    time.Duration // VAULT_RESCAN: full rescan period, default 30s
	Retention time.Duration // VAULT_RETENTION: how long displaced versions are kept, default 168h

	// Ways to sign in. At least one is required.
	PasswordHash string // VAULT_PASSWORD_HASH: output of `vaultd hash-password`
	TOTPSecret   string // VAULT_TOTP_SECRET: output of `vaultd new-totp`; required with the password
	GoogleID     string // VAULT_GOOGLE_CLIENT_ID
	GoogleSecret string // VAULT_GOOGLE_CLIENT_SECRET
	AllowedEmail string // VAULT_ALLOWED_EMAIL: the one Google account that may sign in
	DevToken     string // VAULT_DEV_TOKEN: development only; refused together with VAULT_PUBLIC_URL

	SessionIdle time.Duration // VAULT_SESSION_IDLE: a session ends this long after its last use, default 168h

	// Warnings are about settings that are still set but mean nothing any
	// more (see Retired); the server logs them and starts.
	Warnings []string

	// Push on write: upload a note to the cloud right after it is saved.
	PushRemote   string        // VAULT_PUSH_REMOTE: rclone remote of the vault, e.g. vaultpush:; unset: off
	Rclone       string        // VAULT_RCLONE: rclone binary, default "rclone" from PATH
	RcloneConfig string        // VAULT_RCLONE_CONFIG: rclone config file; unset: rclone's default
	PushDelay    time.Duration // VAULT_PUSH_DELAY: upload this long after the last save of a note, default 10s
	PushMaxDelay time.Duration // VAULT_PUSH_MAX_DELAY: but at the latest this long after the first unsent save, default 60s
}

// Retired lists variables that earlier versions read, with what became of
// them. A settings file or an environment that still sets one is not an
// error: the value is ignored with a warning.
var Retired = map[string]string{
	"VAULT_SESSION_MAX": "sessions no longer end at a fixed time after sign-in, only VAULT_SESSION_IDLE after their last use; the value is ignored",
}

// retiredWarnings returns a warning for each retired variable lookup has.
func retiredWarnings(lookup func(key string) (string, bool)) []string {
	var out []string
	for _, key := range sortedKeys(Retired) {
		if v, ok := lookup(key); ok && v != "" {
			out = append(out, key+" is set: "+Retired[key])
		}
	}
	return out
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// Load reads and validates the configuration from the environment.
func Load() (*Config, error) {
	c, err := From(os.LookupEnv)
	if err != nil {
		return nil, err
	}
	c.Warnings = retiredWarnings(os.LookupEnv)
	return c, nil
}

// LoadFile reads the configuration from a settings file. A variable that
// is set in the environment, even to an empty value, takes precedence over
// the same variable in the file.
func LoadFile(path string) (*Config, error) {
	lookup, err := FileLookup(path)
	if err != nil {
		return nil, err
	}
	c, err := From(lookup)
	if err != nil {
		return nil, err
	}
	c.Warnings = retiredWarnings(lookup)
	// The file holds secrets; inside the vault it would be served and synced.
	if Inside(path, c.VaultRoot) {
		return nil, fmt.Errorf("the settings file %s is inside the vault; keep it outside", path)
	}
	return c, nil
}

// From reads and validates the configuration, taking each variable from
// lookup. An empty value means the same as an absent one, except for
// VAULT_EXCLUDE, where it means "exclude nothing".
func From(lookup func(key string) (string, bool)) (*Config, error) {
	get := func(key string) string {
		if v, ok := lookup(key); ok && v != "" {
			return v
		}
		return Default(key)
	}
	c := &Config{
		VaultRoot:    get("VAULT_ROOT"),
		SafetyDir:    get("VAULT_SAFETY_DIR"),
		StateDir:     get("VAULT_STATE_DIR"),
		Listen:       get("LISTEN_ADDR"),
		PublicURL:    strings.TrimRight(get("VAULT_PUBLIC_URL"), "/"),
		PasswordHash: get("VAULT_PASSWORD_HASH"),
		TOTPSecret:   get("VAULT_TOTP_SECRET"),
		GoogleID:     get("VAULT_GOOGLE_CLIENT_ID"),
		GoogleSecret: get("VAULT_GOOGLE_CLIENT_SECRET"),
		AllowedEmail: get("VAULT_ALLOWED_EMAIL"),
		DevToken:     get("VAULT_DEV_TOKEN"),
		ReadOnly:     get("VAULT_READ_ONLY") == "1",
		PushRemote:   strings.TrimSpace(get("VAULT_PUSH_REMOTE")),
		Rclone:       get("VAULT_RCLONE"),
		RcloneConfig: get("VAULT_RCLONE_CONFIG"),
	}
	for _, d := range []struct {
		dst *time.Duration
		key string
	}{
		{&c.Rescan, "VAULT_RESCAN"},
		{&c.Retention, "VAULT_RETENTION"},
		{&c.SessionIdle, "VAULT_SESSION_IDLE"},
		{&c.PushDelay, "VAULT_PUSH_DELAY"},
		{&c.PushMaxDelay, "VAULT_PUSH_MAX_DELAY"},
	} {
		v, err := time.ParseDuration(get(d.key))
		if err != nil || v <= 0 {
			return nil, fmt.Errorf("%s: not a positive duration", d.key)
		}
		*d.dst = v
	}
	if v, ok := lookup("VAULT_EXCLUDE"); ok {
		c.Excluded = ParseExcluded(v)
	}
	if err := c.validate(); err != nil {
		return nil, err
	}
	return c, nil
}

// ParseExcluded splits a VAULT_EXCLUDE value: comma- or newline-separated
// paths. The result is never nil: an empty value is an empty list, which
// is not the same as the default list.
func ParseExcluded(v string) []string {
	out := []string{}
	for _, p := range strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == '\n' }) {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// Google reports whether Google sign-in is configured.
func (c *Config) Google() bool { return c.GoogleID != "" }

func (c *Config) validate() error {
	switch {
	case c.VaultRoot == "":
		return errors.New("VAULT_ROOT is not set")
	case c.SafetyDir == "":
		return errors.New("VAULT_SAFETY_DIR is not set")
	}
	host, _, err := net.SplitHostPort(c.Listen)
	if err != nil {
		return fmt.Errorf("LISTEN_ADDR: %w", err)
	}
	// The server speaks plain HTTP and is meant to sit behind a reverse
	// proxy on the same machine that terminates TLS. It never listens on
	// an address reachable from outside.
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("LISTEN_ADDR %q is not a loopback address", c.Listen)
	}

	if c.PublicURL != "" {
		u, err := url.Parse(c.PublicURL)
		if err != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.User != nil {
			return errors.New("VAULT_PUBLIC_URL must look like https://vault.example.org")
		}
		if u.Scheme != "https" {
			return errors.New("VAULT_PUBLIC_URL must be https")
		}
		if c.DevToken != "" {
			return errors.New("VAULT_DEV_TOKEN is for local development and cannot be combined with VAULT_PUBLIC_URL")
		}
	}

	password := c.PasswordHash != "" || c.TOTPSecret != ""
	if password && (c.PasswordHash == "" || c.TOTPSecret == "") {
		return errors.New("password sign-in needs both VAULT_PASSWORD_HASH and VAULT_TOTP_SECRET")
	}
	google := c.GoogleID != "" || c.GoogleSecret != "" || c.AllowedEmail != ""
	if google {
		if c.GoogleID == "" || c.GoogleSecret == "" || c.AllowedEmail == "" {
			return errors.New("Google sign-in needs VAULT_GOOGLE_CLIENT_ID, VAULT_GOOGLE_CLIENT_SECRET and VAULT_ALLOWED_EMAIL")
		}
		if c.PublicURL == "" {
			return errors.New("Google sign-in needs VAULT_PUBLIC_URL")
		}
	}
	if c.DevToken != "" && len(c.DevToken) < 24 {
		return errors.New("VAULT_DEV_TOKEN must be at least 24 characters")
	}
	if !password && !google && c.DevToken == "" {
		return errors.New("no way to sign in is configured: set a password (VAULT_PASSWORD_HASH and VAULT_TOTP_SECRET), Google sign-in, or VAULT_DEV_TOKEN for development")
	}
	if (password || google) && c.StateDir == "" {
		return errors.New("VAULT_STATE_DIR is not set")
	}
	if strings.HasPrefix(c.PushRemote, "-") {
		return errors.New("VAULT_PUSH_REMOTE must be an rclone remote such as vaultpush: or remote:Vault")
	}
	if c.PushRemote != "" && !strings.Contains(c.PushRemote, ":") && Inside(c.PushRemote, c.VaultRoot) {
		// A local directory is a valid rclone remote (used in tests).
		return errors.New("VAULT_PUSH_REMOTE must not point into the vault")
	}
	if c.StateDir != "" {
		if Inside(c.StateDir, c.VaultRoot) {
			return errors.New("VAULT_STATE_DIR must be outside the vault")
		}
	}
	return nil
}

// Inside reports whether path is dir or lies under it, following symbolic
// links. When that cannot be established, the answer is yes.
func Inside(path, dir string) bool {
	p, err1 := filepath.Abs(path)
	d, err2 := filepath.Abs(dir)
	if err1 != nil || err2 != nil {
		return true
	}
	if r, err := filepath.EvalSymlinks(d); err == nil {
		d = r
	}
	// The state directory may not exist yet; resolve its nearest ancestor.
	for q := p; ; q = filepath.Dir(q) {
		if r, err := filepath.EvalSymlinks(q); err == nil {
			p = filepath.Join(r, strings.TrimPrefix(p, q))
			break
		}
		if q == filepath.Dir(q) {
			break
		}
	}
	rel, err := filepath.Rel(d, p)
	return err != nil || rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// SessionSettings returns where the server keeps its sessions and how long
// one lives after its last use, from lookup, without the rest of the
// configuration having to be valid: ending sessions must work even when
// the settings would not start the server.
func SessionSettings(lookup func(key string) (string, bool)) (stateDir string, idle time.Duration, err error) {
	get := func(key string) string {
		if v, ok := lookup(key); ok && v != "" {
			return v
		}
		return Default(key)
	}
	if idle, err = time.ParseDuration(get("VAULT_SESSION_IDLE")); err != nil || idle <= 0 {
		return "", 0, errors.New("VAULT_SESSION_IDLE: not a positive duration")
	}
	return get("VAULT_STATE_DIR"), idle, nil
}

// FileLookup looks a variable up in the environment and then in the
// settings file at path, the way LoadFile does. The file must exist.
func FileLookup(path string) (func(key string) (string, bool), error) {
	f, err := ReadEnvFile(path)
	if err != nil {
		return nil, err
	}
	if !f.Exists() {
		return nil, fmt.Errorf("settings file %s does not exist (create it with: vaultd config %s)", path, path)
	}
	return func(key string) (string, bool) {
		if v, ok := os.LookupEnv(key); ok {
			return v, true
		}
		return f.Lookup(key)
	}, nil
}
