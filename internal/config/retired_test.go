package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A production settings file written before VAULT_SESSION_MAX was retired
// still starts the server, with a warning.
func TestRetiredSettingWarnsAndStarts(t *testing.T) {
	dir := t.TempDir()
	for _, f := range Fields {
		t.Setenv(f.Key, "")
		os.Unsetenv(f.Key)
	}
	t.Setenv("VAULT_SESSION_MAX", "")
	os.Unsetenv("VAULT_SESSION_MAX")
	path := filepath.Join(dir, "env")
	content := "VAULT_ROOT=" + filepath.Join(dir, "vault") + "\nVAULT_SAFETY_DIR=" + filepath.Join(dir, "safety") +
		"\nVAULT_DEV_TOKEN=0123456789abcdef01234567\nVAULT_SESSION_MAX=720h\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := LoadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Warnings) != 1 || !strings.Contains(c.Warnings[0], "VAULT_SESSION_MAX") {
		t.Fatalf("warnings: %q", c.Warnings)
	}
	if c.SessionIdle.Hours() != 168 {
		t.Fatalf("idle %v", c.SessionIdle)
	}
	// Even a value that is not a duration only warns.
	os.WriteFile(path, []byte(strings.Replace(content, "720h", "forever", 1)), 0o600)
	if c, err := LoadFile(path); err != nil || len(c.Warnings) != 1 {
		t.Fatalf("%v, %q", err, c.Warnings)
	}
	// Without it, no warning.
	os.WriteFile(path, []byte(strings.Replace(content, "VAULT_SESSION_MAX=720h\n", "", 1)), 0o600)
	if c, err := LoadFile(path); err != nil || len(c.Warnings) != 0 {
		t.Fatalf("%v, %q", err, c.Warnings)
	}
	// The environment too.
	os.Unsetenv("VAULT_ROOT")
	t.Setenv("VAULT_ROOT", filepath.Join(dir, "vault"))
	t.Setenv("VAULT_SAFETY_DIR", filepath.Join(dir, "safety"))
	t.Setenv("VAULT_DEV_TOKEN", "0123456789abcdef01234567")
	t.Setenv("VAULT_SESSION_MAX", "720h")
	if c, err := Load(); err != nil || len(c.Warnings) != 1 {
		t.Fatalf("%v, %q", err, c.Warnings)
	}
}

// Sessions can be listed and ended with settings that would not start the server.
func TestSessionSettings(t *testing.T) {
	look := func(m map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
	}
	dir, idle, err := SessionSettings(look(map[string]string{"VAULT_STATE_DIR": "/s"}))
	if err != nil || dir != "/s" || idle.Hours() != 168 {
		t.Fatalf("%q %v %v", dir, idle, err)
	}
	if _, idle, _ := SessionSettings(look(map[string]string{"VAULT_SESSION_IDLE": "24h"})); idle.Hours() != 24 {
		t.Fatalf("idle %v", idle)
	}
	if _, _, err := SessionSettings(look(map[string]string{"VAULT_SESSION_IDLE": "-1h"})); err == nil {
		t.Fatal("a negative idle time is accepted")
	}
}
