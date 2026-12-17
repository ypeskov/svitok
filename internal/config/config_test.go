package config

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestValidate(t *testing.T) {
	dir := t.TempDir()
	vault := filepath.Join(dir, "vault")
	base := func() map[string]string {
		return map[string]string{"VAULT_ROOT": vault, "VAULT_SAFETY_DIR": filepath.Join(dir, "safety")}
	}
	prod := func() map[string]string {
		m := base()
		m["VAULT_STATE_DIR"] = filepath.Join(dir, "state")
		m["VAULT_PUBLIC_URL"] = "https://vault.example.org"
		m["VAULT_PASSWORD_HASH"] = "$argon2id$..."
		m["VAULT_TOTP_SECRET"] = "JBSWY3DPEHPK3PXP"
		return m
	}
	all := []string{"VAULT_ROOT", "VAULT_SAFETY_DIR", "VAULT_STATE_DIR", "VAULT_PUBLIC_URL", "VAULT_PASSWORD_HASH", "VAULT_TOTP_SECRET",
		"VAULT_GOOGLE_CLIENT_ID", "VAULT_GOOGLE_CLIENT_SECRET", "VAULT_ALLOWED_EMAIL", "VAULT_DEV_TOKEN", "LISTEN_ADDR", "VAULT_SESSION_IDLE", "VAULT_EXCLUDE"}
	load := func(env map[string]string) error {
		for _, k := range all {
			t.Setenv(k, env[k])
		}
		_, err := Load()
		return err
	}
	with := func(m map[string]string, kv ...string) map[string]string {
		for i := 0; i < len(kv); i += 2 {
			m[kv[i]] = kv[i+1]
		}
		return m
	}

	ok := map[string]map[string]string{
		"development":         with(base(), "VAULT_DEV_TOKEN", "0123456789abcdef01234567"),
		"password":            prod(),
		"password and Google": with(prod(), "VAULT_GOOGLE_CLIENT_ID", "id", "VAULT_GOOGLE_CLIENT_SECRET", "s", "VAULT_ALLOWED_EMAIL", "a@b.c"),
	}
	for name, env := range ok {
		if err := load(env); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}

	bad := map[string]struct {
		env  map[string]string
		want string
	}{
		"no way to sign in":            {base(), "no way to sign in"},
		"public address":               {with(prod(), "LISTEN_ADDR", "0.0.0.0:3000"), "loopback"},
		"external address":             {with(prod(), "LISTEN_ADDR", "192.168.1.5:3000"), "loopback"},
		"dev token in production":      {with(prod(), "VAULT_DEV_TOKEN", "0123456789abcdef01234567"), "VAULT_DEV_TOKEN"},
		"short dev token":              {with(base(), "VAULT_DEV_TOKEN", "short"), "24 characters"},
		"plain http public URL":        {with(prod(), "VAULT_PUBLIC_URL", "http://vault.example.org"), "https"},
		"public URL with a path":       {with(prod(), "VAULT_PUBLIC_URL", "https://example.org/vault"), "VAULT_PUBLIC_URL"},
		"password without TOTP":        {with(prod(), "VAULT_TOTP_SECRET", ""), "both"},
		"TOTP without password":        {with(prod(), "VAULT_PASSWORD_HASH", ""), "both"},
		"Google without e-mail":        {with(prod(), "VAULT_GOOGLE_CLIENT_ID", "id", "VAULT_GOOGLE_CLIENT_SECRET", "s"), "VAULT_ALLOWED_EMAIL"},
		"Google without public URL":    {with(with(base(), "VAULT_STATE_DIR", filepath.Join(dir, "st")), "VAULT_GOOGLE_CLIENT_ID", "id", "VAULT_GOOGLE_CLIENT_SECRET", "s", "VAULT_ALLOWED_EMAIL", "a@b.c"), "VAULT_PUBLIC_URL"},
		"no state directory":           {with(prod(), "VAULT_STATE_DIR", ""), "VAULT_STATE_DIR"},
		"state directory in the vault": {with(prod(), "VAULT_STATE_DIR", filepath.Join(vault, ".state")), "outside the vault"},
		"state directory is the vault": {with(prod(), "VAULT_STATE_DIR", vault), "outside the vault"},
		"bad duration":                 {with(prod(), "VAULT_SESSION_IDLE", "-1h"), "VAULT_SESSION_IDLE"},
	}
	for name, c := range bad {
		err := load(c.env)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: got %v, want an error mentioning %q", name, err, c.want)
		}
	}
}

func TestPushSettings(t *testing.T) {
	dir := t.TempDir()
	vault := filepath.Join(dir, "vault")
	set := func(kv ...string) {
		env := map[string]string{
			"VAULT_ROOT": vault, "VAULT_SAFETY_DIR": filepath.Join(dir, "safety"), "VAULT_DEV_TOKEN": "0123456789abcdef01234567",
			"VAULT_PUSH_REMOTE": "", "VAULT_RCLONE": "", "VAULT_RCLONE_CONFIG": "", "VAULT_PUSH_DELAY": "", "VAULT_PUSH_MAX_DELAY": "",
		}
		for i := 0; i < len(kv); i += 2 {
			env[kv[i]] = kv[i+1]
		}
		for k, v := range env {
			t.Setenv(k, v)
		}
	}

	set()
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.PushRemote != "" {
		t.Errorf("push is on by default: remote %q", c.PushRemote)
	}
	if c.Rclone != "rclone" || c.PushDelay.String() != "10s" || c.PushMaxDelay.String() != "1m0s" {
		t.Errorf("defaults: rclone %q, delay %v, max delay %v", c.Rclone, c.PushDelay, c.PushMaxDelay)
	}

	set("VAULT_PUSH_REMOTE", " vaultpush: ", "VAULT_RCLONE", "/opt/rclone", "VAULT_RCLONE_CONFIG", "/srv/rclone.conf", "VAULT_PUSH_DELAY", "2s")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if c.PushRemote != "vaultpush:" || c.Rclone != "/opt/rclone" || c.RcloneConfig != "/srv/rclone.conf" || c.PushDelay.String() != "2s" {
		t.Errorf("settings not read: %+v", c)
	}

	for name, kv := range map[string][]string{
		"remote that looks like an option": {"VAULT_PUSH_REMOTE", "--config=/etc/passwd"},
		"local remote inside the vault":    {"VAULT_PUSH_REMOTE", filepath.Join(vault, "sub")},
		"local remote that is the vault":   {"VAULT_PUSH_REMOTE", vault},
		"bad delay":                        {"VAULT_PUSH_REMOTE", "vaultpush:", "VAULT_PUSH_DELAY", "soon"},
	} {
		set(kv...)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "VAULT_PUSH") {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}
