package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ypeskov/svitok/internal/auth"
)

func TestSessionsCommand(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "state")
	env := filepath.Join(dir, "env")
	t.Setenv("VAULT_STATE_DIR", "")
	os.Unsetenv("VAULT_STATE_DIR")
	os.WriteFile(env, []byte("VAULT_STATE_DIR="+state+"\nVAULT_SESSION_MAX=720h\n"), 0o600)
	server, err := auth.New(auth.Options{DevToken: "0123456789abcdef01234567", StateDir: state})
	if err != nil {
		t.Fatal(err)
	}
	id, _ := server.NewSession("dev", "Browser/9")

	var out bytes.Buffer
	if err := sessions([]string{env}, &out); err != nil || !strings.Contains(out.String(), "1 open session") || !strings.Contains(out.String(), "Browser/9") {
		t.Fatalf("list: %v\n%s", err, out.String())
	}
	out.Reset()
	if err := sessions([]string{"revoke-all", env}, &out); err != nil || !strings.Contains(out.String(), "Ended 1 session") {
		t.Fatalf("revoke-all: %v\n%s", err, out.String())
	}
	if server.Valid(id) {
		t.Fatal("the session lives on")
	}
	for _, args := range [][]string{{"--bogus", env}, {env, env}, {"revoke-all", filepath.Join(dir, "missing")}} {
		if err := sessions(args, &out); err == nil {
			t.Errorf("%q accepted", args)
		}
	}
	os.WriteFile(env, []byte("VAULT_DEV_TOKEN=0123456789abcdef01234567\n"), 0o600)
	if err := sessions([]string{env}, &out); err == nil || !strings.Contains(err.Error(), "VAULT_STATE_DIR is not set") {
		t.Errorf("without a state folder: %v", err)
	}
}
