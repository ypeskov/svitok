package config

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

// EnvFile is a settings file: one KEY=value per line, in the subset of the
// systemd EnvironmentFile format described below, so that the same file
// can be given to `vaultd -c` and to a unit's EnvironmentFile=.
//
//   - Blank lines and lines starting with # or ; are kept as they are.
//   - An unquoted value runs to the end of the line; spaces around it are
//     dropped, and a backslash makes the next character literal.
//   - 'single quotes' keep every character as it is.
//   - "double quotes" let a backslash escape ", \, $ and `.
//   - A dollar sign is never expanded.
//
// Values that span lines are not supported. Editing keeps comments, blank
// lines and variables this program does not know.
type EnvFile struct {
	lines  []envLine
	exists bool
}

type envLine struct {
	raw   string // the line as read; rebuilt when the value changes
	key   string // "" for a comment or a blank line
	value string
}

var envKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// ReadEnvFile reads a settings file. A file that does not exist reads as
// an empty one; Exists tells the two apart.
func ReadEnvFile(path string) (*EnvFile, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return &EnvFile{}, nil
	}
	if err != nil {
		return nil, err
	}
	f, err := ParseEnvFile(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	f.exists = true
	return f, nil
}

// ParseEnvFile parses the content of a settings file.
func ParseEnvFile(data []byte) (*EnvFile, error) {
	f := &EnvFile{}
	text := strings.TrimSuffix(string(data), "\n")
	if text == "" {
		return f, nil
	}
	for i, raw := range strings.Split(text, "\n") {
		raw = strings.TrimSuffix(raw, "\r")
		line := strings.TrimSpace(raw)
		if line == "" || line[0] == '#' || line[0] == ';' {
			// systemd continues such a comment onto the next line and so
			// would not see the assignment there.
			if strings.HasSuffix(line, "\\") {
				return nil, fmt.Errorf("line %d: a comment must not end with a backslash", i+1)
			}
			f.lines = append(f.lines, envLine{raw: raw})
			continue
		}
		key, rest, ok := strings.Cut(line, "=")
		key = strings.TrimSpace(key)
		if !ok || !envKey.MatchString(key) {
			return nil, fmt.Errorf("line %d: expected NAME=value", i+1)
		}
		value, err := unquoteEnv(rest)
		if err != nil {
			return nil, fmt.Errorf("line %d (%s): %w", i+1, key, err)
		}
		f.lines = append(f.lines, envLine{raw: raw, key: key, value: value})
	}
	return f, nil
}

func unquoteEnv(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	var b strings.Builder
	switch s[0] {
	case '\'':
		end := strings.IndexByte(s[1:], '\'')
		if end < 0 {
			return "", errors.New("no closing single quote")
		}
		if strings.TrimSpace(s[end+2:]) != "" {
			return "", errors.New("text after the closing quote")
		}
		return s[1 : end+1], nil
	case '"':
		for i := 1; i < len(s); i++ {
			switch c := s[i]; {
			case c == '"':
				if strings.TrimSpace(s[i+1:]) != "" {
					return "", errors.New("text after the closing quote")
				}
				return b.String(), nil
			case c == '\\' && i+1 < len(s):
				i++
				if !strings.ContainsRune("\"\\$`", rune(s[i])) {
					b.WriteByte('\\')
				}
				b.WriteByte(s[i])
			default:
				b.WriteByte(c)
			}
		}
		return "", errors.New("no closing double quote")
	}
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' {
			if i++; i == len(s) {
				return "", errors.New("a value continued on the next line is not supported")
			}
		}
		b.WriteByte(s[i])
	}
	return b.String(), nil
}

// quoteEnv writes a value so that unquoteEnv, and systemd, read it back
// unchanged.
func quoteEnv(v string) (string, error) {
	for _, r := range v {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("the value contains a line break or a control character")
		}
	}
	switch {
	case !strings.ContainsAny(v, "\\'\"") && strings.TrimSpace(v) == v:
		return v, nil
	case !strings.Contains(v, "'"):
		return "'" + v + "'", nil
	}
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(v); i++ {
		if strings.IndexByte("\"\\$`", v[i]) >= 0 {
			b.WriteByte('\\')
		}
		b.WriteByte(v[i])
	}
	b.WriteByte('"')
	return b.String(), nil
}

// Exists reports whether the file was there when it was read.
func (f *EnvFile) Exists() bool { return f.exists }

// Lookup returns the value of a variable. As with systemd, the last
// assignment wins.
func (f *EnvFile) Lookup(key string) (string, bool) {
	for i := len(f.lines) - 1; i >= 0; i-- {
		if f.lines[i].key == key {
			return f.lines[i].value, true
		}
	}
	return "", false
}

// Set assigns a variable in place, or adds it at the end. A line whose
// value does not change is left exactly as it was written.
func (f *EnvFile) Set(key, value string) error {
	if !envKey.MatchString(key) {
		return fmt.Errorf("%q is not a variable name", key)
	}
	quoted, err := quoteEnv(value)
	if err != nil {
		return fmt.Errorf("%s: %w", key, err)
	}
	last := -1
	for i, l := range f.lines {
		if l.key == key {
			last = i
		}
	}
	if last < 0 {
		f.lines = append(f.lines, envLine{raw: key + "=" + quoted, key: key, value: value})
		return nil
	}
	if f.lines[last].value != value {
		f.lines[last] = envLine{raw: key + "=" + quoted, key: key, value: value}
	}
	// Earlier assignments of the same variable were dead already.
	kept := f.lines[:0]
	for i, l := range f.lines {
		if l.key != key || i == last {
			kept = append(kept, l)
		}
	}
	f.lines = kept
	return nil
}

// Unset removes every assignment of a variable.
func (f *EnvFile) Unset(key string) {
	kept := f.lines[:0]
	for _, l := range f.lines {
		if l.key != key {
			kept = append(kept, l)
		}
	}
	f.lines = kept
}

// Bytes returns the content of the file.
func (f *EnvFile) Bytes() []byte {
	var b bytes.Buffer
	for _, l := range f.lines {
		b.WriteString(l.raw)
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// Write replaces the file at path atomically. The file holds secrets, so
// it is readable by its owner only, and so is a directory created for it.
func (f *EnvFile) Write(path string) error {
	// Write through a symbolic link rather than replace it with a file.
	if target, err := filepath.EvalSymlinks(path); err == nil {
		path = target
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".svitok-settings-*") // created with mode 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(f.Bytes()); err != nil {
		tmp.Close()
		return err
	}
	// Keep the owner of the file being replaced where that is possible
	// (root editing a file the service user reads); otherwise it becomes
	// the editing user's.
	if st, err := os.Stat(path); err == nil {
		if sys, ok := st.Sys().(*syscall.Stat_t); ok {
			_ = tmp.Chown(int(sys.Uid), int(sys.Gid))
		}
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	f.exists = true
	return nil
}
