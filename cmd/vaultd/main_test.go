package main

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/config"
	"github.com/ypeskov/svitok/internal/push"
	"github.com/ypeskov/svitok/internal/vault"
)

func TestPusherOnlyWhenConfiguredAndWritable(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "safety")})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	// A binary that does not exist: if anything were started, it would fail loudly.
	cfg := func(remote string, readOnly bool) *config.Config {
		return &config.Config{PushRemote: remote, ReadOnly: readOnly, Rclone: filepath.Join(base, "no-such-rclone"),
			PushDelay: time.Second, PushMaxDelay: time.Second}
	}
	for name, c := range map[string]*config.Config{
		"no remote":               cfg("", false),
		"read-only with a remote": cfg("vaultpush:", true),
		"read-only and no remote": cfg("", true),
	} {
		if p := newPusher(c, v, log, func(push.State) {}); p != nil {
			p.Close()
			t.Errorf("%s: a pusher was created", name)
		}
	}
	p := newPusher(cfg("vaultpush:", false), v, log, func(push.State) {})
	if p == nil {
		t.Fatal("remote configured and writable: no pusher")
	}
	p.Close()
}
