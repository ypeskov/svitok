// vaultd serves an Obsidian vault to a browser.
//
//	vaultd                  run the server (configuration from the environment)
//	vaultd -c FILE          run the server with the settings file FILE; the environment overrides it
//	vaultd config [--unit NAME] [FILE]
//	                        edit the settings file in the terminal; as root, offer to
//	                        restart the systemd service that reads it
//	vaultd sessions [FILE]  list the open sessions of the server that reads the settings file FILE
//	vaultd sessions revoke-all [FILE]
//	                        end every session; the running server honours it at once
//	vaultd hash-password    read a password from standard input, print its hash
//	vaultd new-totp [name]  print a new TOTP secret and the address for an authenticator app
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/ypeskov/svitok/internal/api"
	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/config"
	"github.com/ypeskov/svitok/internal/push"
	"github.com/ypeskov/svitok/internal/setup"
	"github.com/ypeskov/svitok/internal/vault"
	"github.com/ypeskov/svitok/internal/watch"
	"github.com/ypeskov/svitok/web"
	"golang.org/x/term"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	var err error
	switch {
	case len(os.Args) > 1 && os.Args[1] == "hash-password":
		err = hashPassword()
	case len(os.Args) > 1 && os.Args[1] == "new-totp":
		err = newTOTP(os.Args[2:])
	case len(os.Args) > 1 && os.Args[1] == "config":
		err = editSettings(os.Args[2:])
	case len(os.Args) > 1 && os.Args[1] == "sessions":
		err = sessions(os.Args[2:], os.Stdout)
	case len(os.Args) == 3 && (os.Args[1] == "-c" || os.Args[1] == "--config"):
		err = run(log, os.Args[2])
	case len(os.Args) > 1:
		err = fmt.Errorf("unknown command %q (commands: config [--unit NAME] [FILE], sessions [revoke-all] [FILE], hash-password, new-totp; option: -c FILE)", os.Args[1])
	default:
		err = run(log, "")
	}
	if err != nil {
		log.Error("fatal", "err", err)
		os.Exit(1)
	}
}

// hashPassword reads one line from standard input, so that the password
// never appears in the process list or the shell history.
func hashPassword() error {
	fmt.Fprintln(os.Stderr, "Type the password (at least 8 characters) and press Enter:")
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && line == "" {
		return err
	}
	hash, err := auth.HashPassword(strings.TrimRight(line, "\r\n"))
	if err != nil {
		return err
	}
	fmt.Println(hash)
	return nil
}

func newTOTP(args []string) error {
	account := "owner"
	if len(args) > 0 {
		account = args[0]
	}
	secret, err := auth.NewTOTPSecret()
	if err != nil {
		return err
	}
	fmt.Println("VAULT_TOTP_SECRET=" + secret)
	uri := auth.TOTPURI(secret, account)
	fmt.Println("Add it to an authenticator app by hand, or as a QR code of this address:")
	fmt.Println(uri)
	// The code itself, when somebody is there to scan it; output that is
	// piped or redirected stays plain text.
	if term.IsTerminal(int(os.Stdout.Fd())) {
		if code, _, err := setup.QRLines(uri); err == nil {
			fmt.Println()
			for _, line := range code {
				fmt.Println(" " + line)
			}
		}
	}
	return nil
}

// editSettings opens the settings editor.
func editSettings(args []string) error {
	path, unit, err := settingsTarget(args, os.Geteuid(), os.UserConfigDir)
	if err != nil {
		return err
	}
	return setup.Run(path, unit, os.Stdin, os.Stdout)
}

// sessions lists the open sessions, or with revoke-all ends them all. The
// settings file is found as for `vaultd config`; only VAULT_STATE_DIR and
// VAULT_SESSION_IDLE are read from it, so that sessions can be ended even
// when the rest of the settings would not start the server.
func sessions(args []string, out io.Writer) error {
	revoke := len(args) > 0 && args[0] == "revoke-all"
	if revoke {
		args = args[1:]
	}
	for _, a := range args {
		if strings.HasPrefix(a, "-") && a != "-" {
			return fmt.Errorf("unknown option %s; usage: vaultd sessions [revoke-all] [FILE]", a)
		}
	}
	if len(args) > 1 {
		return errors.New("usage: vaultd sessions [revoke-all] [FILE]")
	}
	path, _, err := settingsTarget(args, os.Geteuid(), os.UserConfigDir)
	if err != nil {
		return err
	}
	// The file only, not this shell's environment: that is what the
	// service reads, and what the sessions screen of `vaultd config` uses.
	f, err := config.ReadEnvFile(path)
	if err != nil {
		return err
	}
	if !f.Exists() {
		return fmt.Errorf("settings file %s does not exist", path)
	}
	dir, idle, err := setup.SessionStore(f.Lookup)
	if err != nil {
		return err
	}
	if revoke {
		n, err := auth.RevokeAll(dir, idle, time.Now())
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "Ended %s in %s. The running server refuses them from their next request on; "+
			"open tabs and installed apps go to the sign-in screen. No restart is needed.\n", setup.EndedText(n), dir)
		return nil
	}
	list, err := auth.ListSessions(dir, idle, time.Now())
	if err != nil {
		return err
	}
	for _, l := range setup.SessionLines(list, dir, idle) {
		fmt.Fprintln(out, l)
	}
	return nil
}

// settingsTarget reads the arguments of `vaultd config`: the settings file
// and, with --unit, the service to offer a restart of. Without a file it
// is svitok/env in the user's configuration directory, except for root:
// under sudo that is /root/.config/svitok/env, a file no service reads,
// and the owner would restart the service and see nothing change.
func settingsTarget(args []string, euid int, configDir func() (string, error)) (path, unit string, err error) {
	const usage = "usage: vaultd config [--unit NAME] [FILE]"
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--unit" || a == "-unit":
			if i++; i == len(args) || args[i] == "" {
				return "", "", errors.New(usage)
			}
			unit = args[i]
		case strings.HasPrefix(a, "--unit="):
			if unit = strings.TrimPrefix(a, "--unit="); unit == "" {
				return "", "", errors.New(usage)
			}
		case strings.HasPrefix(a, "-") && a != "-":
			return "", "", fmt.Errorf("unknown option %s; %s", a, usage)
		case path != "":
			return "", "", errors.New(usage)
		default:
			path = a
		}
	}
	if path != "" {
		return path, unit, nil
	}
	if euid == 0 {
		return "", "", errors.New("as root, name the settings file: without one this would edit root's own " +
			"~/.config/svitok/env, which no service reads. On a server installed as in DEPLOY.md: vaultd config /etc/svitok/env")
	}
	dir, err := configDir()
	if err != nil {
		return "", "", fmt.Errorf("no default place for the settings file (%w); name one: vaultd config FILE", err)
	}
	return filepath.Join(dir, "svitok", "env"), unit, nil
}

// newPusher returns the uploader for push on write, or nil when the
// feature is off: no remote configured, or a read-only server.
func newPusher(cfg *config.Config, v *vault.Vault, log *slog.Logger, onState func(push.State)) *push.Pusher {
	if cfg.PushRemote == "" || cfg.ReadOnly {
		return nil
	}
	return push.New(push.Options{
		Remote: &push.Rclone{Bin: cfg.Rclone, Config: cfg.RcloneConfig, Remote: cfg.PushRemote},
		Read: func(rel string) (string, []byte, error) {
			f, err := v.Read(rel)
			if err != nil {
				return "", nil, err
			}
			if f.Unstable {
				return "", nil, errors.New("file is being written")
			}
			return f.Path, f.Content, nil
		},
		Excluded: func(rel string) bool { return v.Policy().Excluded(strings.Split(rel, "/")) },
		OnState:  onState,
		Log:      log, Quiet: cfg.PushDelay, MaxWait: cfg.PushMaxDelay,
	})
}

// run serves the vault. The configuration comes from the environment and,
// when settings names a file, from that file as well.
func run(log *slog.Logger, settings string) error {
	var cfg *config.Config
	var err error
	if settings != "" {
		cfg, err = config.LoadFile(settings)
	} else {
		cfg, err = config.Load()
	}
	if err != nil {
		return err
	}
	for _, w := range cfg.Warnings {
		log.Warn("settings: " + w)
	}
	authMgr, err := auth.New(auth.Options{
		DevToken: cfg.DevToken, PasswordHash: cfg.PasswordHash, TOTPSecret: cfg.TOTPSecret, AllowedEmail: cfg.AllowedEmail,
		StateDir: cfg.StateDir, Idle: cfg.SessionIdle, Log: log,
	})
	if err != nil {
		return err
	}
	var google *auth.OIDC
	if cfg.Google() {
		google, err = auth.NewOIDC(auth.OIDCConfig{
			ClientID: cfg.GoogleID, ClientSecret: cfg.GoogleSecret, AllowedEmail: cfg.AllowedEmail,
			RedirectURL: cfg.PublicURL + "/auth/google/callback",
		})
		if err != nil {
			return err
		}
	}

	var srv *api.Server
	v, err := vault.Open(vault.Options{
		Root: cfg.VaultRoot, SafetyDir: cfg.SafetyDir, Excluded: cfg.Excluded, Retention: cfg.Retention,
		OnLateConflict: func(c vault.LateConflict) {
			log.Warn("late conflict", "path", c.Path, "safetyId", c.SafetyID, "reason", c.Reason)
			srv.PublishLateConflict(c)
		},
		OnWarning: func(path string, err error) {
			log.Error("done, but not cleanly", "path", path, "err", err)
		},
	})
	if err != nil {
		return err
	}
	defer v.Close()
	if v.SafetyAcrossMounts() {
		log.Warn("the safety store is in another mount point than the vault: files cannot be renamed into it and are copied instead; " +
			"with systemd this is what two ReadWritePaths entries do (see DEPLOY.md)")
	}
	// Push on write. Off unless a remote is configured; a read-only server
	// changes nothing, so it has nothing to push either.
	var store api.Store = v
	pusher := newPusher(cfg, v, log, func(st push.State) { srv.PublishPushState(st) })
	if pusher != nil {
		defer pusher.Close()
		store = push.Wrap(v, pusher)
	}
	// The watcher needs the server to publish to and the server needs the
	// watcher's hashes; the watcher is set before the server starts
	// listening and never changes after.
	var w *watch.Watcher
	known := func() map[string]watch.Known {
		if w == nil {
			return nil
		}
		return w.Known()
	}
	srv = api.New(store, api.Options{Auth: authMgr, Google: google, Static: web.Dist(), PublicURL: cfg.PublicURL, ReadOnly: cfg.ReadOnly, Push: pusher, Known: known, Log: log})

	w, err = watch.New(v, cfg.Rescan, srv.PublishChange)
	if err != nil {
		return err
	}
	defer w.Close()

	httpSrv := &http.Server{
		Addr: cfg.Listen, Handler: srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		// No WriteTimeout: the event stream stays open.
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() { errc <- httpSrv.ListenAndServe() }()
	password, dev := authMgr.Methods()
	log.Info("listening", "settings", settings, "addr", cfg.Listen, "vault", cfg.VaultRoot, "publicURL", cfg.PublicURL,
		"password", password, "google", google != nil, "devToken", dev, "readOnly", cfg.ReadOnly, "push", pusher != nil)
	if dev {
		log.Warn("the development token is enabled; do not use this configuration on a public server")
	}
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdown); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}
