package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnvFileParse(t *testing.T) {
	f, err := ParseEnvFile([]byte(strings.Join([]string{
		"# a comment",
		"",
		"; another",
		"VAULT_ROOT=/srv/my vault",
		"  LISTEN_ADDR =  127.0.0.1:3001  ",
		"VAULT_PASSWORD_HASH=$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$a2V5",
		`VAULT_PUBLIC_URL="https://vault.example.org"`,
		`SINGLE='a \ b $HOME "c"'`,
		`DOUBLE="a \" \\ \$ \x # b"`,
		`BARE=a\ b\\c # not a comment`,
		"EMPTY=",
		"TWICE=1",
		"TWICE=2\r",
	}, "\n") + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{
		"VAULT_ROOT":          "/srv/my vault",
		"LISTEN_ADDR":         "127.0.0.1:3001",
		"VAULT_PASSWORD_HASH": "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$a2V5",
		"VAULT_PUBLIC_URL":    "https://vault.example.org",
		"SINGLE":              `a \ b $HOME "c"`,
		"DOUBLE":              `a " \ $ \x # b`,
		"BARE":                `a b\c # not a comment`,
		"EMPTY":               "",
		"TWICE":               "2",
	} {
		if got, ok := f.Lookup(key); !ok || got != want {
			t.Errorf("%s = %q, %v; want %q", key, got, ok, want)
		}
	}
	if _, ok := f.Lookup("ABSENT"); ok {
		t.Error("a variable that is not in the file was found")
	}

	for name, text := range map[string]string{
		"no equals sign":         "VAULT_ROOT /srv/vault",
		"shell export":           "export VAULT_ROOT=/srv/vault",
		"bad name":               "1X=2",
		"open single quote":      "A='b",
		"open double quote":      `A="b`,
		"text after a quote":     "A='b' c",
		"continued line":         `A=b\`,
		"empty name":             "=b",
		"second line is wrong":   "A=1\nnonsense",
		"comment that continues": "# note \\\nA=1",
	} {
		if _, err := ParseEnvFile([]byte(text)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Whatever value is stored comes back the same, and a file that is not
// changed is written back byte for byte.
func TestEnvFileRoundTrip(t *testing.T) {
	values := []string{
		"", "plain", "/srv/my vault", " leading", "trailing ", `back\slash`, "it's", `say "hi"`, `both ' and "`,
		"$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$a2V5", "a#b", "#start", ";start", "`cmd`", `'"\$` + "`", "папка/заметки", "a=b", `\`,
	}
	f := &EnvFile{}
	for i, v := range values {
		if err := f.Set("K"+string(rune('A'+i)), v); err != nil {
			t.Fatalf("%q: %v", v, err)
		}
	}
	back, err := ParseEnvFile(f.Bytes())
	if err != nil {
		t.Fatalf("%v\n%s", err, f.Bytes())
	}
	for i, v := range values {
		if got, ok := back.Lookup("K" + string(rune('A'+i))); !ok || got != v {
			t.Errorf("stored %q, read back %q (%v)\n%s", v, got, ok, f.Bytes())
		}
	}
	for _, v := range []string{"two\nlines", "tab\there", "nul\x00"} {
		if err := f.Set("BAD", v); err == nil {
			t.Errorf("%q was accepted", v)
		}
	}
	if err := f.Set("not a name", "x"); err == nil {
		t.Error("a bad variable name was accepted")
	}

	original := "# settings\n\nVAULT_ROOT = '/srv/vault'\n#VAULT_READ_ONLY=1\nOTHER=\"kept\"\n"
	f, err = ParseEnvFile([]byte(original))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Set("VAULT_ROOT", "/srv/vault"); err != nil {
		t.Fatal(err)
	}
	if string(f.Bytes()) != original {
		t.Errorf("an unchanged file was rewritten:\n%s", f.Bytes())
	}
}

func TestEnvFileEdit(t *testing.T) {
	f, err := ParseEnvFile([]byte("# top\nA=1\nB=old\n\n# about C\nC=3\nB=dead\n"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Set("B", "new value"); err != nil {
		t.Fatal(err)
	}
	if err := f.Set("D", "4"); err != nil {
		t.Fatal(err)
	}
	f.Unset("A")
	f.Unset("ABSENT")
	// The live assignment of B was the last one; it is the one that stays.
	if got, want := string(f.Bytes()), "# top\n\n# about C\nC=3\nB=new value\nD=4\n"; got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
}

func TestEnvFileWrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "env")
	f, err := ReadEnvFile(path)
	if err != nil || f.Exists() {
		t.Fatalf("a missing file: err %v, exists %v", err, f.Exists())
	}
	if err := f.Set("VAULT_ROOT", "/srv/vault"); err != nil {
		t.Fatal(err)
	}
	if err := f.Write(path); err != nil {
		t.Fatal(err)
	}
	if !f.Exists() {
		t.Error("a written file does not exist")
	}
	assertMode := func(p string, want os.FileMode) {
		t.Helper()
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if st.Mode().Perm() != want {
			t.Errorf("%s has mode %o, want %o", p, st.Mode().Perm(), want)
		}
	}
	assertMode(path, 0o600)
	assertMode(filepath.Dir(path), 0o700)

	// A file that was readable by others is not after a save.
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if f, err = ReadEnvFile(path); err != nil || !f.Exists() {
		t.Fatalf("err %v, exists %v", err, f.Exists())
	}
	if v, _ := f.Lookup("VAULT_ROOT"); v != "/srv/vault" {
		t.Errorf("read back %q", v)
	}
	if err := f.Write(path); err != nil {
		t.Fatal(err)
	}
	assertMode(path, 0o600)

	// A symbolic link is written through, not replaced.
	link := filepath.Join(dir, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := f.Set("X", "1"); err != nil {
		t.Fatal(err)
	}
	if err := f.Write(link); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Lstat(link); err != nil || st.Mode()&os.ModeSymlink == 0 {
		t.Errorf("the link was replaced: %v, %v", st, err)
	}
	if data, _ := os.ReadFile(path); !strings.Contains(string(data), "X=1") {
		t.Errorf("the target was not written: %s", data)
	}
	// Nothing but the file is left behind.
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Errorf("left in the directory: %v", entries)
	}
}

func TestLoadFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "env")
	for _, f := range Fields {
		t.Setenv(f.Key, "")
		os.Unsetenv(f.Key)
	}
	if _, err := LoadFile(path); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Errorf("a missing file: %v", err)
	}
	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	base := "VAULT_ROOT=" + filepath.Join(dir, "vault") + "\nVAULT_SAFETY_DIR=" + filepath.Join(dir, "safety") + "\nVAULT_DEV_TOKEN=0123456789abcdef01234567\n"

	write(base + "VAULT_RESCAN=5s\nVAULT_READ_ONLY=1\nLISTEN_ADDR=127.0.0.1:3005\n")
	c, err := LoadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if c.VaultRoot != filepath.Join(dir, "vault") || c.Rescan.String() != "5s" || !c.ReadOnly || c.Listen != "127.0.0.1:3005" {
		t.Errorf("settings not read from the file: %+v", c)
	}
	if c.Retention.String() != "168h0m0s" || c.Rclone != "rclone" {
		t.Errorf("defaults: %+v", c)
	}
	if c.Excluded != nil {
		t.Errorf("no VAULT_EXCLUDE must leave the default list in force, got %q", c.Excluded)
	}

	// The environment wins, also when it sets a variable to nothing.
	t.Setenv("VAULT_RESCAN", "7s")
	t.Setenv("VAULT_READ_ONLY", "")
	if c, err = LoadFile(path); err != nil {
		t.Fatal(err)
	}
	if c.Rescan.String() != "7s" || c.ReadOnly {
		t.Errorf("the environment did not override the file: rescan %v, read-only %v", c.Rescan, c.ReadOnly)
	}

	// The exclusion list: absent, empty and filled are three different things.
	write(base + "VAULT_EXCLUDE=\n")
	if c, err = LoadFile(path); err != nil || c.Excluded == nil || len(c.Excluded) != 0 {
		t.Errorf("an empty VAULT_EXCLUDE: %q, %v", c.Excluded, err)
	}
	write(base + "VAULT_EXCLUDE='Private, Assistant/logs'\n")
	if c, err = LoadFile(path); err != nil || strings.Join(c.Excluded, "|") != "Private|Assistant/logs" {
		t.Errorf("VAULT_EXCLUDE from the file: %q, %v", c.Excluded, err)
	}
	t.Setenv("VAULT_EXCLUDE", "Other")
	if c, err = LoadFile(path); err != nil || strings.Join(c.Excluded, "|") != "Other" {
		t.Errorf("VAULT_EXCLUDE from the environment: %q, %v", c.Excluded, err)
	}

	// The file is validated like the environment is.
	write(base + "LISTEN_ADDR=0.0.0.0:3000\n")
	if _, err := LoadFile(path); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Errorf("a public listen address from the file: %v", err)
	}
	// A settings file inside the vault is refused, wherever the vault is named.
	if err := os.MkdirAll(filepath.Join(dir, "vault", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	inVault := filepath.Join(dir, "vault", "sub", "env")
	if err := os.WriteFile(inVault, []byte(base), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadFile(inVault); err == nil || !strings.Contains(err.Error(), "inside the vault") {
		t.Errorf("a settings file inside the vault: %v", err)
	}
	if err := os.WriteFile(inVault, []byte(strings.SplitN(base, "\n", 2)[1]), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VAULT_ROOT", filepath.Join(dir, "vault"))
	if _, err := LoadFile(inVault); err == nil || !strings.Contains(err.Error(), "inside the vault") {
		t.Errorf("a settings file inside the vault named by the environment: %v", err)
	}
	os.Unsetenv("VAULT_ROOT")

	write("VAULT_ROOT\n")
	if _, err := LoadFile(path); err == nil || !strings.Contains(err.Error(), "line 1") {
		t.Errorf("a malformed file: %v", err)
	}
}

// Every setting the server reads is described, so that the editor offers it.
func TestFieldsCoverTheConfiguration(t *testing.T) {
	asked := map[string]bool{}
	_, _ = From(func(key string) (string, bool) { asked[key] = true; return "", false })
	// From stops at the first error; give it enough to get to the end.
	_, err := From(func(key string) (string, bool) {
		asked[key] = true
		switch key {
		case "VAULT_ROOT", "VAULT_SAFETY_DIR":
			return "/nonexistent/" + key, true
		case "VAULT_DEV_TOKEN":
			return "0123456789abcdef01234567", true
		}
		return "", false
	})
	if err != nil {
		t.Fatal(err)
	}
	described := map[string]bool{}
	for _, f := range Fields {
		if described[f.Key] {
			t.Errorf("%s is described twice", f.Key)
		}
		described[f.Key] = true
		if f.Label == "" || f.Group == "" || f.Help == "" {
			t.Errorf("%s: label, group or help is missing", f.Key)
		}
		if !asked[f.Key] {
			t.Errorf("%s is described but the server does not read it", f.Key)
		}
	}
	for key := range asked {
		if !described[key] {
			t.Errorf("%s is read by the server but not described in Fields", key)
		}
	}
}

// The environment-only start: the exclusion list is absent, empty or filled.
func TestLoadExcludedFromTheEnvironment(t *testing.T) {
	dir := t.TempDir()
	for _, f := range Fields {
		t.Setenv(f.Key, "")
		os.Unsetenv(f.Key)
	}
	t.Setenv("VAULT_ROOT", filepath.Join(dir, "vault"))
	t.Setenv("VAULT_SAFETY_DIR", filepath.Join(dir, "safety"))
	t.Setenv("VAULT_DEV_TOKEN", "0123456789abcdef01234567")
	c, err := Load()
	if err != nil || c.Excluded != nil {
		t.Fatalf("unset: %q, %v", c.Excluded, err)
	}
	t.Setenv("VAULT_EXCLUDE", "")
	if c, err = Load(); err != nil || c.Excluded == nil || len(c.Excluded) != 0 {
		t.Fatalf("empty: %q, %v", c.Excluded, err)
	}
	t.Setenv("VAULT_EXCLUDE", " A/b ,, C\nD ")
	if c, err = Load(); err != nil || strings.Join(c.Excluded, "|") != "A/b|C|D" {
		t.Fatalf("filled: %q, %v", c.Excluded, err)
	}
}
