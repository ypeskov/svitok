package setup

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/config"
)

type fixture struct {
	t         *testing.T
	m         *Model
	dir, path string
	vault     string
}

// open starts the editor on a settings file with the given content ("" for
// a file that does not exist) next to an empty vault.
func open(t *testing.T, content string) *fixture {
	t.Helper()
	dir := t.TempDir()
	fx := &fixture{t: t, dir: dir, path: filepath.Join(dir, "conf", "env"), vault: filepath.Join(dir, "vault")}
	if err := os.MkdirAll(fx.vault, 0o755); err != nil {
		t.Fatal(err)
	}
	if content != "" {
		if err := os.MkdirAll(filepath.Dir(fx.path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fx.path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	m, err := New(fx.path)
	if err != nil {
		t.Fatal(err)
	}
	m.Resize(250, 60)
	fx.m = m
	return fx
}

func (fx *fixture) press(types ...KeyType) {
	for _, k := range types {
		fx.m.Key(Key{Type: k})
	}
}

func (fx *fixture) typ(s string) {
	for _, r := range s {
		fx.m.Key(Key{Type: KeyRune, Rune: r})
	}
}

// goTo moves the cursor to a setting with the arrow keys.
func (fx *fixture) goTo(key string) {
	fx.t.Helper()
	fx.press(KeyHome)
	for range config.Fields {
		if fx.m.field().Key == key {
			return
		}
		fx.press(KeyDown)
	}
	fx.t.Fatalf("no setting %s", key)
}

// set types a value into a setting.
func (fx *fixture) set(key, value string) {
	fx.t.Helper()
	fx.goTo(key)
	fx.press(KeyEnter, KeyCtrlU)
	fx.typ(value)
	fx.press(KeyEnter)
	if fx.m.mode != browse {
		fx.t.Fatalf("%s = %q was not accepted: %s", key, value, fx.m.msg)
	}
}

func (fx *fixture) saved() string {
	fx.t.Helper()
	data, err := os.ReadFile(fx.path)
	if err != nil {
		fx.t.Fatal(err)
	}
	return string(data)
}

func (fx *fixture) noFile() {
	fx.t.Helper()
	if _, err := os.Stat(fx.path); err == nil {
		fx.t.Errorf("the settings file was written:\n%s", fx.saved())
	}
}

var ansi = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)

func (fx *fixture) screen() string { return ansi.ReplaceAllString(fx.m.View(), "") }

func (fx *fixture) fillDev() {
	fx.set("VAULT_ROOT", fx.vault)
	fx.set("VAULT_SAFETY_DIR", filepath.Join(fx.dir, "safety"))
	fx.set("VAULT_DEV_TOKEN", "0123456789abcdef01234567")
}

func TestCreateSettingsFromNothing(t *testing.T) {
	fx := open(t, "")
	if s := fx.screen(); !strings.Contains(s, "Not ready: VAULT_ROOT is not set") {
		t.Errorf("an empty configuration is not reported:\n%s", s)
	}
	fx.fillDev()
	fx.set("VAULT_RESCAN", "45s")
	fx.goTo("VAULT_READ_ONLY")
	fx.press(KeyEnter)
	if s := fx.screen(); !strings.Contains(s, "The configuration is complete") || !strings.Contains(s, "[modified]") {
		t.Errorf("screen:\n%s", s)
	}
	fx.noFile()
	fx.typ("s")
	if !strings.HasPrefix(fx.m.msg, "Saved") {
		t.Fatalf("not saved: %s", fx.m.msg)
	}
	want := "VAULT_ROOT=" + fx.vault + "\nVAULT_SAFETY_DIR=" + filepath.Join(fx.dir, "safety") +
		"\nVAULT_READ_ONLY=1\nVAULT_RESCAN=45s\nVAULT_DEV_TOKEN=0123456789abcdef01234567\n"
	if got := fx.saved(); got != want {
		t.Errorf("file:\n%s\nwant:\n%s", got, want)
	}
	if st, _ := os.Stat(fx.path); st.Mode().Perm() != 0o600 {
		t.Errorf("mode %o", st.Mode().Perm())
	}
	// What was saved is what the server reads.
	for _, f := range config.Fields {
		t.Setenv(f.Key, "")
		os.Unsetenv(f.Key)
	}
	c, err := config.LoadFile(fx.path)
	if err != nil {
		t.Fatal(err)
	}
	if c.VaultRoot != fx.vault || !c.ReadOnly || c.Rescan.String() != "45s" {
		t.Errorf("loaded: %+v", c)
	}
	// Nothing left to save: q leaves at once.
	fx.typ("q")
	if !fx.m.Done() {
		t.Error("q did not close a saved editor")
	}
}

func TestEditKeepsTheRestOfTheFile(t *testing.T) {
	fx := open(t, "")
	original := "# production settings\nVAULT_ROOT='" + fx.vault + "'\n\n# where replaced versions go\nVAULT_SAFETY_DIR=" + filepath.Join(fx.dir, "safety") +
		"\nVAULT_DEV_TOKEN=0123456789abcdef01234567\nVAULT_EXCLUDE=\nRCLONE_CACHE_DIR=/var/cache/x\nVAULT_RETENTION=24h\n#VAULT_READ_ONLY=1\n"
	fx = &fixture{t: t, dir: fx.dir, path: fx.path, vault: fx.vault}
	if err := os.MkdirAll(filepath.Dir(fx.path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fx.path, []byte(original), 0o644); err != nil {
		t.Fatal(err)
	}
	m, err := New(fx.path)
	if err != nil {
		t.Fatal(err)
	}
	m.Resize(250, 60)
	fx.m = m

	s := fx.screen()
	for _, want := range []string{fx.vault, "(empty: nothing is hidden)", "24h", "•••••••• (set)"} {
		if !strings.Contains(s, want) {
			t.Errorf("the screen does not show %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "0123456789abcdef01234567") {
		t.Error("a secret is shown in the list")
	}

	// Saving without a change rewrites nothing but the permissions.
	fx.typ("s")
	if got := fx.saved(); got != original {
		t.Errorf("an unchanged file was rewritten:\n%s", got)
	}
	if st, _ := os.Stat(fx.path); st.Mode().Perm() != 0o600 {
		t.Errorf("mode %o after a save", st.Mode().Perm())
	}

	fx.set("LISTEN_ADDR", "127.0.0.1:3111")
	fx.goTo("VAULT_RETENTION")
	fx.typ("x") // back to the default
	fx.typ("s")
	want := strings.Replace(original, "VAULT_RETENTION=24h\n", "", 1) + "LISTEN_ADDR=127.0.0.1:3111\n"
	if got := fx.saved(); got != want {
		t.Errorf("file:\n%s\nwant:\n%s", got, want)
	}
}

// The hidden-paths list: clearing the field goes back to the default list
// and can never produce "hide nothing".
func TestHiddenPaths(t *testing.T) {
	fx := open(t, "")
	fx.fillDev()
	if s := fx.screen(); !strings.Contains(s, ".obsidian, .trash  (default)") {
		t.Errorf("the default list is not shown:\n%s", s)
	}
	fx.set("VAULT_EXCLUDE", "Private, Assistant/logs")
	fx.typ("s")
	if !strings.Contains(fx.saved(), "VAULT_EXCLUDE=Private, Assistant/logs\n") {
		t.Errorf("file:\n%s", fx.saved())
	}
	for _, nothing := range []string{"", ",", " , ,", ".obsidian ,.trash"} {
		fx.set("VAULT_EXCLUDE", "Private")
		fx.set("VAULT_EXCLUDE", nothing)
		fx.typ("s")
		if strings.Contains(fx.saved(), "VAULT_EXCLUDE") {
			t.Errorf("%q was written instead of going back to the default:\n%s", nothing, fx.saved())
		}
	}
	// Editing the default list starts from it: adding a folder keeps the rest hidden.
	fx.goTo("VAULT_EXCLUDE")
	fx.press(KeyEnter)
	fx.typ(",Private,")
	fx.press(KeyEnter)
	fx.typ("s")
	if !strings.Contains(fx.saved(), "VAULT_EXCLUDE=.obsidian, .trash, Private\n") {
		t.Errorf("file:\n%s", fx.saved())
	}
	// An entry that would match nothing is not accepted.
	for _, bad := range []string{"./Private", "../other", "a/../b", `a\b`} {
		fx.goTo("VAULT_EXCLUDE")
		fx.press(KeyEnter, KeyCtrlU)
		fx.typ(bad)
		fx.press(KeyEnter)
		if fx.m.mode != edit || !strings.Contains(fx.screen(), "Not a path inside the vault") {
			t.Errorf("%q was accepted", bad)
		}
		fx.press(KeyEsc)
	}
}

// A change made to the file by somebody else while the editor is open is
// not overwritten.
func TestFileChangedUnderTheEditor(t *testing.T) {
	fx := open(t, "")
	fx.fillDev()
	fx.typ("s")
	other := fx.saved() + "VAULT_EXCLUDE=Private\n"
	if err := os.WriteFile(fx.path, []byte(other), 0o600); err != nil {
		t.Fatal(err)
	}
	fx.set("VAULT_RESCAN", "45s")
	fx.typ("s")
	fx.typ("s")
	if !strings.Contains(fx.m.msg, "changed by another program") || fx.saved() != other {
		t.Errorf("message %q, file:\n%s", fx.m.msg, fx.saved())
	}

	// Also when the file appears, or disappears, meanwhile.
	fx = open(t, "")
	fx.fillDev()
	if err := os.MkdirAll(filepath.Dir(fx.path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fx.path, []byte("VAULT_EXCLUDE=Private\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fx.typ("s")
	if !strings.Contains(fx.m.msg, "changed by another program") || fx.saved() != "VAULT_EXCLUDE=Private\n" {
		t.Errorf("a file that appeared: message %q, file:\n%s", fx.m.msg, fx.saved())
	}
	fx = open(t, "# empty\n")
	fx.fillDev()
	os.Remove(fx.path)
	fx.typ("s")
	if !strings.Contains(fx.m.msg, "changed by another program") {
		t.Errorf("a file that disappeared: message %q", fx.m.msg)
	}
	fx.noFile()
}

func TestEditing(t *testing.T) {
	fx := open(t, "")
	fx.goTo("VAULT_PUBLIC_URL")
	fx.press(KeyEnter)
	fx.typ("https://exmple.org")
	fx.press(KeyLeft, KeyLeft, KeyLeft, KeyLeft, KeyLeft, KeyLeft, KeyLeft, KeyLeft)
	fx.typ("a")
	fx.press(KeyHome, KeyDelete, KeyEnd, KeyBackspace)
	fx.typ("g")
	if s := fx.screen(); !strings.Contains(s, "Public URL: ttps://example.org") {
		t.Errorf("the input line:\n%s", s)
	}
	fx.press(KeyEsc)
	if _, ok := fx.m.vals["VAULT_PUBLIC_URL"]; ok || fx.m.dirty {
		t.Error("Esc kept the typed value")
	}

	// A duration that is not one keeps the editor open.
	fx.goTo("VAULT_RESCAN")
	fx.press(KeyEnter)
	fx.typ("soon")
	fx.press(KeyEnter)
	if fx.m.mode != edit || !strings.Contains(fx.screen(), "Not a positive duration") {
		t.Errorf("a bad duration was accepted:\n%s", fx.screen())
	}
	fx.press(KeyCtrlU)
	fx.typ("-5s")
	fx.press(KeyEnter)
	if fx.m.mode != edit {
		t.Error("a negative duration was accepted")
	}
	fx.press(KeyEsc)

	// Paths become absolute.
	home, _ := os.UserHomeDir()
	fx.set("VAULT_STATE_DIR", "~/svitok-state")
	if got := fx.m.vals["VAULT_STATE_DIR"]; got != filepath.Join(home, "svitok-state") {
		t.Errorf("~ was expanded to %q", got)
	}
	fx.set("VAULT_STATE_DIR", "rel/state")
	if got := fx.m.vals["VAULT_STATE_DIR"]; !filepath.IsAbs(got) || !strings.HasSuffix(got, "/rel/state") {
		t.Errorf("a relative path became %q", got)
	}

	// Read-only is a switch.
	fx.goTo("VAULT_READ_ONLY")
	fx.typ(" ")
	if fx.m.vals["VAULT_READ_ONLY"] != "1" {
		t.Error("not switched on")
	}
	fx.press(KeyEnter)
	if _, ok := fx.m.vals["VAULT_READ_ONLY"]; ok {
		t.Error("not switched off")
	}
}

func TestPassword(t *testing.T) {
	fx := open(t, "")
	fx.goTo("VAULT_PASSWORD_HASH")
	fx.press(KeyEnter)
	fx.typ("short")
	fx.press(KeyEnter)
	if fx.m.mode != edit || !strings.Contains(fx.screen(), "at least 8 characters") {
		t.Errorf("a short password:\n%s", fx.screen())
	}
	fx.press(KeyCtrlU)
	fx.typ("correct horse")
	if s := fx.screen(); strings.Contains(s, "correct horse") || !strings.Contains(s, "New password: •••••••••••••") {
		t.Errorf("the password is not masked:\n%s", s)
	}
	fx.press(KeyEnter)
	fx.typ("correct hoarse")
	fx.press(KeyEnter)
	if fx.m.mode != edit || !strings.Contains(fx.screen(), "differ") || fx.m.dirty {
		t.Errorf("two different entries:\n%s", fx.screen())
	}
	fx.typ("correct horse")
	fx.press(KeyEnter)
	if !strings.Contains(fx.screen(), "Repeat the password") {
		t.Errorf("no second entry asked:\n%s", fx.screen())
	}
	fx.typ("correct horse")
	fx.press(KeyEnter)
	hash := fx.m.vals["VAULT_PASSWORD_HASH"]
	if fx.m.mode != browse || !strings.HasPrefix(hash, "$argon2id$") {
		t.Fatalf("mode %v, stored %q, message %q", fx.m.mode, hash, fx.m.msg)
	}

	// The stored hash and a generated secret make a sign-in the server accepts.
	fx.goTo("VAULT_TOTP_SECRET")
	fx.typ("g")
	secret := fx.m.vals["VAULT_TOTP_SECRET"]
	if s := fx.screen(); fx.m.mode != info || !strings.Contains(s, secret) || !strings.Contains(s, "otpauth://totp/") {
		t.Fatalf("the new secret is not shown:\n%s", s)
	}
	fx.press(KeyEnter)
	if strings.Contains(fx.screen(), secret) {
		t.Error("the secret stays on the screen")
	}
	if _, err := auth.New(auth.Options{PasswordHash: hash, TOTPSecret: secret, StateDir: filepath.Join(fx.dir, "state")}); err != nil {
		t.Errorf("the server refuses the password and secret: %v", err)
	}

	fx.goTo("VAULT_DEV_TOKEN")
	fx.typ("g")
	if token := fx.m.vals["VAULT_DEV_TOKEN"]; len(token) < 24 || !strings.Contains(fx.screen(), token) {
		t.Errorf("token %q:\n%s", token, fx.screen())
	}
	fx.press(KeyEnter)
	fx.goTo("VAULT_ROOT")
	fx.typ("g")
	if !strings.Contains(fx.m.msg, "Nothing to generate") {
		t.Errorf("message %q", fx.m.msg)
	}
}

func TestInvalidConfigurationNeedsASecondSave(t *testing.T) {
	fx := open(t, "")
	fx.fillDev()
	fx.set("LISTEN_ADDR", "0.0.0.0:3000")
	fx.typ("s")
	if !strings.Contains(fx.m.msg, "loopback") || !strings.Contains(fx.m.msg, "again") {
		t.Errorf("message %q", fx.m.msg)
	}
	fx.noFile()
	// Any other key withdraws the offer.
	fx.press(KeyDown)
	fx.typ("s")
	fx.noFile()
	fx.typ("s")
	if !strings.Contains(fx.saved(), "LISTEN_ADDR=0.0.0.0:3000") {
		t.Errorf("file:\n%s", fx.saved())
	}

	// A vault folder that is not there is reported too.
	fx.set("LISTEN_ADDR", "")
	fx.set("VAULT_ROOT", filepath.Join(fx.dir, "no-such-vault"))
	if s := fx.screen(); !strings.Contains(s, "vault folder does not exist") {
		t.Errorf("screen:\n%s", s)
	}
}

func TestSettingsFileInsideTheVaultIsRefused(t *testing.T) {
	dir := t.TempDir()
	vault := filepath.Join(dir, "vault")
	if err := os.MkdirAll(vault, 0o755); err != nil {
		t.Fatal(err)
	}
	// Also through a symbolic link into the vault.
	if err := os.Symlink(vault, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	paths := []string{filepath.Join(vault, "env"), filepath.Join(vault, "sub", "env"), filepath.Join(dir, "link", "env")}
	for _, path := range paths {
		m, err := New(path)
		if err != nil {
			t.Fatal(err)
		}
		fx := &fixture{t: t, m: m, dir: dir, path: path, vault: vault}
		fx.fillDev()
		fx.typ("s")
		fx.typ("s")
		if !strings.Contains(fx.m.msg, "inside the vault") {
			t.Errorf("%s: message %q", path, fx.m.msg)
		}
		// With the vault named only by the environment, and nothing in the file.
		t.Setenv("VAULT_ROOT", vault)
		if _, err := New(path); err == nil || !strings.Contains(err.Error(), "inside the vault") {
			t.Errorf("%s with VAULT_ROOT in the environment: %v", path, err)
		}
		os.Unsetenv("VAULT_ROOT")
	}
	unchanged := func() {
		t.Helper()
		var found []string
		filepath.WalkDir(vault, func(p string, _ os.DirEntry, _ error) error { found = append(found, p); return nil })
		if len(found) != 1 {
			t.Errorf("something was created in the vault: %v", found)
		}
	}
	unchanged()

	// A folder that looks like a vault, though no setting names it: the
	// editor does not open there at all, and never creates .obsidian.
	if _, err := New(filepath.Join(vault, ".obsidian", "env")); err == nil {
		t.Error("a file in a new .obsidian folder was opened")
	}
	unchanged()
	if err := os.Mkdir(filepath.Join(vault, ".obsidian"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, path := range append(paths, filepath.Join(vault, ".obsidian", "env"), filepath.Join(vault, "a", "b", "env")) {
		if _, err := New(path); err == nil || !strings.Contains(err.Error(), "Obsidian") {
			t.Errorf("%s in an Obsidian vault: %v", path, err)
		}
	}
	if entries, _ := os.ReadDir(vault); len(entries) != 1 {
		t.Errorf("the vault now holds %v", entries)
	}
	if entries, _ := os.ReadDir(filepath.Join(vault, ".obsidian")); len(entries) != 0 {
		t.Errorf(".obsidian now holds %v", entries)
	}
}

func TestQuitWithUnsavedChanges(t *testing.T) {
	fx := open(t, "")
	fx.fillDev()
	fx.typ("q")
	if fx.m.Done() || !strings.Contains(fx.screen(), "unsaved changes") {
		t.Fatalf("q closed an editor with changes:\n%s", fx.screen())
	}
	fx.press(KeyEsc)
	if fx.m.Done() || fx.m.mode != browse {
		t.Fatal("Esc did not go back")
	}
	fx.press(KeyCtrlC)
	fx.typ("d")
	if !fx.m.Done() {
		t.Fatal("d did not close")
	}
	fx.noFile()

	fx = open(t, "")
	fx.fillDev()
	fx.typ("qs")
	if !fx.m.Done() || !strings.Contains(fx.saved(), "VAULT_ROOT=") {
		t.Error("save and quit")
	}

	// Leaving does not write a configuration the server would refuse.
	fx = open(t, "")
	fx.set("VAULT_ROOT", fx.vault)
	fx.typ("qs")
	if fx.m.Done() || !strings.Contains(fx.m.msg, "Not saved") {
		t.Errorf("done %v, message %q", fx.m.Done(), fx.m.msg)
	}
	fx.noFile()
}

func TestMalformedFileIsNotOpened(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "env")
	if err := os.WriteFile(path, []byte("VAULT_ROOT=/a\nthis is not a setting\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(path); err == nil || !strings.Contains(err.Error(), "line 2") {
		t.Errorf("err = %v", err)
	}
}

// The screen always fits the terminal, and the current setting is on it.
func TestViewFitsTheScreen(t *testing.T) {
	fx := open(t, "")
	fx.fillDev()
	for _, size := range [][2]int{{80, 24}, {200, 60}, {40, 12}, {20, 8}, {5, 3}} {
		fx.m.Resize(size[0], size[1])
		w, h := fx.m.width, fx.m.height
		for i := range config.Fields {
			fx.press(KeyHome)
			for range i {
				fx.press(KeyDown)
			}
			lines := strings.Split(fx.screen(), "\n")
			if len(lines) > h {
				t.Fatalf("%dx%d: %d lines", w, h, len(lines))
			}
			shown := false
			for _, l := range lines {
				if n := len([]rune(l)); n > w {
					t.Fatalf("%dx%d: a line of %d cells: %q", w, h, n, l)
				}
				shown = shown || strings.HasPrefix(l, " > ")
			}
			if !shown {
				t.Fatalf("%dx%d: setting %d is not on the screen:\n%s", w, h, i, strings.Join(lines, "\n"))
			}
		}
	}
	// A long value being typed scrolls instead of growing the line.
	fx.m.Resize(40, 12)
	fx.goTo("VAULT_ROOT")
	fx.press(KeyEnter)
	fx.typ(strings.Repeat("/long-folder-name", 10))
	for _, l := range strings.Split(fx.screen(), "\n") {
		if n := len([]rune(l)); n > 40 {
			t.Errorf("a line of %d cells: %q", n, l)
		}
	}
}

func TestDecodeKeys(t *testing.T) {
	types := func(keys []Key) string {
		var b strings.Builder
		for _, k := range keys {
			if k.Type == KeyRune {
				b.WriteRune(k.Rune)
			} else {
				b.WriteString("<" + map[KeyType]string{KeyUp: "up", KeyDown: "down", KeyLeft: "left", KeyRight: "right", KeyHome: "home", KeyEnd: "end",
					KeyPgUp: "pgup", KeyPgDn: "pgdn", KeyEnter: "enter", KeyEsc: "esc", KeyBackspace: "bs", KeyDelete: "del",
					KeyCtrlC: "^C", KeyCtrlS: "^S", KeyCtrlU: "^U"}[k.Type] + ">")
			}
		}
		return b.String()
	}
	for in, want := range map[string]string{
		"abc":                           "abc",
		"пу ть":                         "пу ть",
		"\x1b[A\x1b[B\x1b[C\x1b[D":      "<up><down><right><left>",
		"\x1bOA\x1bOB":                  "<up><down>",
		"\x1b[H\x1b[F\x1b[1~\x1b[4~":    "<home><end><home><end>",
		"\x1b[3~\x1b[5~\x1b[6~":         "<del><pgup><pgdn>",
		"\r\n\x7f\x08":                  "<enter><enter><bs><bs>",
		"\x03\x13\x15\x01\x05":          "<^C><^S><^U><home><end>",
		"a\x1b[1;5Cb\x1b[200~c\x00\x1f": "abc", // sequences and control codes it does not know
		"\x1bq":                         "<esc>q",
		"x\x1b":                         "x<esc>",
	} {
		keys, rest := decodeKeys([]byte(in), true)
		if got := types(keys); got != want || len(rest) != 0 {
			t.Errorf("%q: got %s (rest %q), want %s", in, got, rest, want)
		}
	}
	// A sequence or a character cut in two by a read is completed by the next.
	for _, parts := range [][2]string{{"\x1b", "[A"}, {"\x1b[", "A"}, {"\x1b[5", "~"}, {"п"[:1], "п"[1:]}} {
		keys, rest := decodeKeys([]byte(parts[0]), false)
		if len(keys) != 0 || string(rest) != parts[0] {
			t.Errorf("%q: keys %v, rest %q", parts[0], keys, rest)
		}
		keys, rest = decodeKeys(append(rest, parts[1]...), false)
		if len(keys) != 1 || len(rest) != 0 {
			t.Errorf("%q + %q: keys %v, rest %q", parts[0], parts[1], keys, rest)
		}
	}
}
