// Package setup is the settings editor behind `vaultd config`: a
// full-screen terminal form over a settings file (config.EnvFile).
//
// Model holds the state and knows nothing about terminals: it takes key
// presses and renders itself to a string. term.go connects it to one.
package setup

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/config"
	"github.com/ypeskov/svitok/internal/vault"
)

type mode int

const (
	browse         mode = iota
	edit                // typing a value for the current field
	info                // a message that stays until a key is pressed
	quitting            // asked what to do with unsaved changes
	askRestart          // saved; asked whether to restart the service
	restarting          // the restart is under way
	sessionsScreen      // the open sessions, and ending them (sessions.go)
)

// Model is the state of the editor.
type Model struct {
	path   string
	file   *config.EnvFile
	disk   []byte // the file as last read or written; nil: it did not exist
	fields []config.Field
	// vals holds the variables that are set. A key that is absent means
	// "use the default"; for VAULT_EXCLUDE a present empty value is a
	// setting of its own ("hide nothing") and is kept if the file has it.
	vals map[string]string

	cur, top      int
	width, height int
	mode          mode
	buf           []rune // edit mode: the text being typed
	pos           int    // edit mode: cursor position in buf
	first         string // password entry: the first of the two entries
	repeat        bool   // password entry: typing the second one
	info          []string
	infoQR        string // info mode: text to draw as a QR code above the message, if it fits
	msg           string
	dirty         bool
	confirmSave   bool // the next "save" writes a configuration that is not valid
	done          bool

	// Restarting the service after a save. Offered only to root on a
	// machine with a service manager (svc), see afterSave.
	svc         Service
	root        bool
	unit        string // named with --unit; "": find it from the file
	restart     string // the unit the question on screen is about
	totpChanged bool   // a saved TOTP secret the running server does not know yet
	quitAfter   bool   // the save was "save and quit"
	pause       func() // between the restart and the look at its result
	todo        func() // work to do after the next redraw (see Pending)
	exitNote    string // what to say on the terminal after the editor is closed

	// The sessions screen.
	sessions   []auth.SessionInfo
	sessErr    error
	sessDir    string
	sessIdle   time.Duration
	confirmEnd bool // asked whether to end them all
}

// New opens the settings file at path; a file that does not exist yet
// starts empty and is created on save.
func New(path string) (*Model, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err := notInVault(abs, ""); err != nil {
		return nil, err
	}
	disk, err := readFile(abs)
	if err != nil {
		return nil, err
	}
	f, err := config.ParseEnvFile(disk)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", abs, err)
	}
	m := &Model{path: abs, file: f, disk: disk, fields: config.Fields, vals: map[string]string{}, width: 80, height: 24}
	for _, fd := range m.fields {
		if v, ok := f.Lookup(fd.Key); ok && (v != "" || fd.Key == "VAULT_EXCLUDE") {
			m.vals[fd.Key] = v
		}
	}
	return m, nil
}

// readFile returns the content of a file, nil if it does not exist.
func readFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if data == nil && err == nil {
		data = []byte{}
	}
	return data, err
}

// notInVault refuses a settings file that lies in a vault: the file holds
// secrets, and a vault is served by this program and synced to other
// machines. A vault is the configured one (root, from the settings or the
// environment) or any folder that has .obsidian in it.
func notInVault(path, root string) error {
	for _, r := range []string{root, os.Getenv("VAULT_ROOT")} {
		if r != "" && config.Inside(path, r) {
			return fmt.Errorf("the settings file %s is inside the vault %s; choose a path outside it", path, r)
		}
	}
	resolved := path
	// The file and its folders may not exist yet: resolve the nearest one that does.
	for dir := filepath.Dir(path); ; dir = filepath.Dir(dir) {
		if r, err := filepath.EvalSymlinks(dir); err == nil {
			resolved = filepath.Join(r, strings.TrimPrefix(path, dir))
			break
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	for dir := filepath.Dir(resolved); ; dir = filepath.Dir(dir) {
		if filepath.Base(dir) == ".obsidian" {
			return fmt.Errorf("the settings file %s is inside an Obsidian folder; choose a path outside the vault", path)
		}
		if _, err := os.Lstat(filepath.Join(dir, ".obsidian")); err == nil {
			return fmt.Errorf("the settings file %s is inside the Obsidian vault %s; choose a path outside it", path, dir)
		}
		if dir == filepath.Dir(dir) {
			return nil
		}
	}
}

// UseService lets the editor offer a restart of the service that reads
// the settings file. root says whether the editor runs as root, which
// restarting takes; unit, if not empty, names the service instead of
// having it found from the file.
func (m *Model) UseService(svc Service, root bool, unit string) {
	m.svc, m.root, m.unit = svc, root, unitName(unit)
	m.pause = func() { time.Sleep(3 * time.Second) }
}

// Pending returns work the model wants done after the screen was redrawn
// (a restart takes seconds, and the screen should say so meanwhile), or nil.
func (m *Model) Pending() func() {
	f := m.todo
	m.todo = nil
	return f
}

// ExitNote is what to print once the editor has left the screen.
func (m *Model) ExitNote() string { return m.exitNote }

// Done reports whether the editor was closed.
func (m *Model) Done() bool { return m.done }

// Path is the settings file being edited.
func (m *Model) Path() string { return m.path }

// Resize tells the model the size of the screen.
func (m *Model) Resize(width, height int) {
	m.width, m.height = max(width, 20), max(height, 8)
}

func (m *Model) field() config.Field { return m.fields[m.cur] }

// Key handles one key press.
func (m *Model) Key(k Key) {
	switch m.mode {
	case edit:
		m.editKey(k)
	case info:
		m.mode, m.info, m.infoQR = browse, nil, ""
		m.done = m.quitAfter
	case askRestart:
		m.restartKey(k)
	case restarting:
		// Keys typed while the restart runs are not for anything.
	case quitting:
		m.quitKey(k)
	case sessionsScreen:
		m.sessionsKey(k)
	default:
		m.browseKey(k)
	}
}

func (m *Model) browseKey(k Key) {
	confirm := m.confirmSave
	m.confirmSave, m.msg = false, ""
	r := k.Rune
	if k.Type != KeyRune {
		r = 0
	}
	switch {
	case k.Type == KeyUp || r == 'k':
		m.cur = max(m.cur-1, 0)
	case k.Type == KeyDown || r == 'j':
		m.cur = min(m.cur+1, len(m.fields)-1)
	case k.Type == KeyPgUp:
		m.cur = max(m.cur-m.bodyHeight()/2, 0)
	case k.Type == KeyPgDn:
		m.cur = min(m.cur+m.bodyHeight()/2, len(m.fields)-1)
	case k.Type == KeyHome:
		m.cur = 0
	case k.Type == KeyEnd:
		m.cur = len(m.fields) - 1
	case k.Type == KeyEnter || r == ' ':
		m.startEdit()
	case k.Type == KeyDelete || r == 'x':
		if _, ok := m.vals[m.field().Key]; ok {
			delete(m.vals, m.field().Key)
			m.dirty = true
		}
	case r == 'g':
		m.generate()
	case r == 'o':
		m.openSessions()
	case k.Type == KeyCtrlS || r == 's':
		m.save(confirm)
	case k.Type == KeyEsc || k.Type == KeyCtrlC || r == 'q':
		if m.dirty {
			m.mode = quitting
		} else {
			m.done = true
		}
	}
}

func (m *Model) quitKey(k Key) {
	switch {
	case k.Type == KeyRune && k.Rune == 's':
		m.mode = browse
		// Leaving must not be the way an invalid configuration gets written.
		if m.save(false) {
			// A question about the restart is answered before leaving.
			m.quitAfter = true
			m.done = m.mode != askRestart
		}
	case k.Type == KeyRune && k.Rune == 'd':
		m.done = true
	case k.Type == KeyEsc || k.Type == KeyCtrlC || (k.Type == KeyRune && k.Rune == 'q'):
		m.mode = browse
	}
}

func (m *Model) startEdit() {
	f := m.field()
	if f.Kind == config.Bool {
		if m.vals[f.Key] == "1" {
			delete(m.vals, f.Key)
		} else {
			m.vals[f.Key] = "1"
		}
		m.dirty = true
		return
	}
	m.mode, m.first, m.repeat = edit, "", false
	m.buf = nil
	if f.Kind == config.Text || f.Kind == config.Path || f.Kind == config.Duration {
		m.buf = []rune(m.vals[f.Key])
	}
	if _, ok := m.vals[f.Key]; !ok && f.Key == "VAULT_EXCLUDE" {
		// The typed list replaces the default one: start from it, so that
		// adding a folder does not uncover the default ones.
		m.buf = []rune(strings.Join(vault.DefaultExcluded, ", "))
	}
	m.pos = len(m.buf)
}

func (m *Model) editKey(k Key) {
	m.msg = ""
	switch k.Type {
	case KeyEsc, KeyCtrlC:
		m.mode, m.buf, m.first = browse, nil, ""
	case KeyEnter:
		m.accept()
	case KeyLeft:
		m.pos = max(m.pos-1, 0)
	case KeyRight:
		m.pos = min(m.pos+1, len(m.buf))
	case KeyHome:
		m.pos = 0
	case KeyEnd:
		m.pos = len(m.buf)
	case KeyBackspace:
		if m.pos > 0 {
			m.buf = append(m.buf[:m.pos-1], m.buf[m.pos:]...)
			m.pos--
		}
	case KeyDelete:
		if m.pos < len(m.buf) {
			m.buf = append(m.buf[:m.pos], m.buf[m.pos+1:]...)
		}
	case KeyCtrlU:
		m.buf, m.pos = nil, 0
	case KeyRune:
		m.buf = append(m.buf[:m.pos], append([]rune{k.Rune}, m.buf[m.pos:]...)...)
		m.pos++
	}
}

// accept takes the typed text as the new value of the current field, or
// leaves the editor open with a message saying what is wrong with it.
func (m *Model) accept() {
	f := m.field()
	text := string(m.buf)
	if f.Kind != config.Password {
		text = strings.TrimSpace(text)
	}
	switch f.Kind {
	case config.Password:
		if !m.repeat {
			if len(text) < 8 {
				m.msg = "The password must be at least 8 characters."
				return
			}
			m.first, m.repeat, m.buf, m.pos = text, true, nil, 0
			return
		}
		if text != m.first {
			m.msg = "The two entries differ. Type the password again."
			m.first, m.repeat, m.buf, m.pos = "", false, nil, 0
			return
		}
		hash, err := auth.HashPassword(text)
		if err != nil {
			m.msg = err.Error()
			return
		}
		text = hash
	case config.Duration:
		if d, err := time.ParseDuration(text); text != "" && (err != nil || d <= 0) {
			m.msg = "Not a positive duration. Examples: 30s, 10m, 168h."
			return
		}
	case config.Path:
		if text != "" {
			p, err := absPath(text)
			if err != nil {
				m.msg = err.Error()
				return
			}
			text = p
		}
	}
	if f.Key == "VAULT_EXCLUDE" {
		// One spelling for the list; a list of nothing but commas is no
		// list, and goes back to the default rather than to "hide nothing".
		list := config.ParseExcluded(text)
		for _, p := range list {
			for _, seg := range strings.Split(p, "/") {
				if seg == "." || seg == ".." || strings.Contains(p, "\\") {
					m.msg = "Not a path inside the vault: " + p + ". Write it like Private or Assistant/logs."
					return
				}
			}
		}
		text = strings.Join(list, ", ")
		if text == strings.Join(vault.DefaultExcluded, ", ") {
			text = ""
		}
	}
	old, had := m.vals[f.Key]
	if text == "" {
		delete(m.vals, f.Key)
	} else {
		m.vals[f.Key] = text
	}
	if now, has := m.vals[f.Key]; now != old || has != had {
		m.dirty = true
	}
	m.mode, m.buf, m.first, m.repeat = browse, nil, "", false
}

// absPath makes a typed path absolute: the settings file is read by a
// server whose working directory and shell are not the ones typed in.
func absPath(p string) (string, error) {
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		p = filepath.Join(home, p[1:])
	}
	return filepath.Abs(p)
}

func (m *Model) generate() {
	switch f := m.field(); f.Key {
	case "VAULT_TOTP_SECRET":
		secret, err := auth.NewTOTPSecret()
		if err != nil {
			m.msg = err.Error()
			return
		}
		m.vals[f.Key], m.dirty = secret, true
		m.mode = info
		m.infoQR = auth.TOTPURI(secret, "owner")
		m.info = []string{
			"A new one-time code secret. The old one stops working once this is saved",
			"and the server restarted. Add the new one to the authenticator app first:",
			"scan the QR code, or type the secret in by hand:",
			"",
			"    " + secret,
			"",
			"The address the QR code holds:",
			"",
			"    " + m.infoQR,
		}
	case "VAULT_DEV_TOKEN":
		raw := make([]byte, 24)
		if _, err := rand.Read(raw); err != nil {
			m.msg = err.Error()
			return
		}
		token := hex.EncodeToString(raw)
		m.vals[f.Key], m.dirty = token, true
		m.mode = info
		m.info = []string{"A new development token. Sign in with it:", "", "    " + token}
	default:
		m.msg = "Nothing to generate for this setting."
	}
}

// check validates the settings as the server would at start.
func (m *Model) check() error {
	_, err := config.From(func(key string) (string, bool) {
		v, ok := m.vals[key]
		return v, ok
	})
	if err != nil {
		return err
	}
	root := m.vals["VAULT_ROOT"]
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		return fmt.Errorf("the vault folder does not exist: %s", root)
	}
	return nil
}

// save writes the settings file. An invalid configuration is written only
// when force is set, that is, on the second request in a row. A file
// inside the vault is never written: it holds secrets, and the vault is
// synced to other machines.
func (m *Model) save(force bool) bool {
	if err := notInVault(m.path, m.vals["VAULT_ROOT"]); err != nil {
		m.msg = "Not saved: " + err.Error()
		return false
	}
	// Somebody else may have edited the file since it was read; writing
	// this copy over it would drop their change without a word.
	if now, err := readFile(m.path); err != nil || !bytes.Equal(now, m.disk) || (now == nil) != (m.disk == nil) {
		m.msg = "Not saved: the file was changed by another program since it was opened. Quit (q, d) and open it again."
		return false
	}
	invalid := m.check()
	if invalid != nil && !force {
		m.msg = "Not saved, the server would not start: " + invalid.Error() + ". Press s again to save anyway."
		m.confirmSave = true
		return false
	}
	// Work on a copy, so that a failure leaves the file in memory as it is on disk.
	f, err := config.ParseEnvFile(m.file.Bytes())
	if err == nil {
		for _, fd := range m.fields {
			if v, ok := m.vals[fd.Key]; ok {
				err = errors.Join(err, f.Set(fd.Key, v))
			} else {
				f.Unset(fd.Key)
			}
		}
		for key := range config.Retired {
			f.Unset(key) // means nothing any more; the server would only warn about it
		}
	}
	if err == nil {
		err = f.Write(m.path)
	}
	if err != nil {
		m.msg = "Not saved: " + err.Error()
		return false
	}
	was, _ := m.file.Lookup("VAULT_TOTP_SECRET")
	if now := m.vals["VAULT_TOTP_SECRET"]; now != "" && now != was {
		m.totpChanged = true
	}
	m.file, m.dirty, m.disk = f, false, f.Bytes()
	m.msg = savedNote
	m.exitNote = "Saved " + m.path + ". The server reads it when it starts: restart it to apply."
	m.afterSave(invalid)
	return true
}

const savedNote = "Saved. The server reads the file when it starts: restart it to apply."

// afterSave decides whether to offer a restart of the service, and says
// what to do instead when it does not. invalid is why the server would
// not start with what was just saved, if it would not.
func (m *Model) afterSave(invalid error) {
	if m.svc == nil || !m.root {
		return // nothing to restart with: the note that a restart is needed stays
	}
	if invalid != nil {
		m.msg = "Saved, but no restart is offered: the server would not start (" + invalid.Error() + ")."
		return
	}
	units := []string{m.unit}
	if m.unit == "" {
		var err error
		if units, err = m.svc.Units(m.path); err != nil {
			m.msg = "Saved. Could not look for the service that reads this file (" + err.Error() + "); restart it yourself."
			return
		}
	} else if !m.svc.Exists(m.unit) {
		m.msg = "Saved. There is no service " + m.unit + "; restart the server yourself."
		return
	}
	switch len(units) {
	case 0:
		m.msg = "Saved. No service reads this file as its EnvironmentFile, so none is restarted. Restart the server yourself, or name the service: --unit NAME."
	case 1:
		m.mode, m.restart, m.msg = askRestart, units[0], ""
	default:
		m.msg = "Saved. Several services read this file (" + strings.Join(units, ", ") + "): run systemctl restart for the right one, or name it: --unit NAME."
	}
}

func (m *Model) restartKey(k Key) {
	if k.Type == KeyRune && (k.Rune == 'y' || k.Rune == 'Y') {
		m.mode = restarting
		m.todo = m.doRestart
		return
	}
	m.mode, m.msg = browse, savedNote
	m.done = m.quitAfter
}

func (m *Model) doRestart() {
	unit := m.restart
	err := m.svc.Restart(unit)
	if err == nil {
		m.pause() // a server that cannot start has usually said so by now
	}
	active, log := m.svc.State(unit)
	m.mode, m.infoQR = info, ""
	switch {
	case err != nil:
		m.info = []string{"Restarting " + unit + " failed: " + err.Error()}
	case !active:
		m.info = []string{unit + " was restarted but is NOT running."}
	default:
		m.info = []string{unit + " was restarted and is running with the new settings."}
		m.totpChanged = false
		m.exitNote = "Saved " + m.path + " and restarted " + unit + "."
	}
	if len(log) > 0 {
		m.info = append(m.info, "", "The last lines of its log:", "")
		for _, l := range log {
			m.info = append(m.info, "  "+l)
		}
	}
}

// --- rendering ---------------------------------------------------------------

const (
	sgrReset   = "\x1b[0m"
	sgrBold    = "\x1b[1m"
	sgrDim     = "\x1b[2m"
	sgrReverse = "\x1b[7m"
	sgrRed     = "\x1b[31m"
	sgrGreen   = "\x1b[32m"
	sgrYellow  = "\x1b[33m"
)

const labelWidth = 28

// footerHeight is what View puts under the list: a rule, two lines of
// help, two of status, two for the message or the input line, the keys.
const footerHeight = 8

func (m *Model) bodyHeight() int { return max(m.height-2-footerHeight, 1) }

// display returns how the value of a field is shown in the list, and
// whether it is a real value (as opposed to a default or "not set").
func (m *Model) display(f config.Field) (string, bool) {
	v, ok := m.vals[f.Key]
	switch {
	case f.Kind == config.Bool:
		if v == "1" {
			return "yes", true
		}
		return "no", false
	case !ok && f.Key == "VAULT_EXCLUDE":
		return strings.Join(vault.DefaultExcluded, ", ") + "  (default)", false
	case !ok && f.Default != "":
		return f.Default + "  (default)", false
	case !ok:
		return "not set", false
	case f.Kind == config.Secret || f.Kind == config.Password:
		return "•••••••• (set)", true
	case v == "":
		return "(empty: nothing is hidden)", true
	}
	return v, true
}

// View renders the screen: exactly height lines, none wider than width.
func (m *Model) View() string {
	w := m.width
	var out []string
	title := " svitok settings"
	if m.dirty {
		title += " [modified]"
	}
	title += ": "
	// A path too long for the line loses its beginning, not the file name.
	name := []rune(m.path)
	if room := w - len([]rune(title)); len(name) > room && room > 1 {
		name = append([]rune("…"), name[len(name)-room+1:]...)
	}
	out = append(out, sgrBold+fit(title+string(name), w)+sgrReset, "")

	if m.mode == info {
		var text []string
		for _, l := range m.info {
			text = append(text, wrap(" "+l, w)...)
		}
		if m.infoQR != "" {
			// The code is of no use cut in half: all of it, or a word on why not.
			if code, cw, err := QRLines(m.infoQR); err == nil && cw+1 <= w && len(out)+len(code)+1+len(text)+2 <= m.height {
				for _, l := range code {
					out = append(out, " "+l)
				}
				out = append(out, "")
			} else if err == nil {
				text = append(text, "", sgrYellow+fit(fmt.Sprintf(" No room for the QR code: it needs a window of %d by %d characters.", cw+1, len(out)+len(code)+1+len(text)+2), w)+sgrReset)
			}
		}
		out = append(out, text...)
		out = append(out, "", sgrDim+fit(" Press any key to go on.", w)+sgrReset)
		return finish(out, m.height)
	}

	if m.mode == sessionsScreen {
		for _, l := range m.sessionsLines() {
			if l.cut {
				out = append(out, fit(" "+l.text, w))
				continue
			}
			for _, part := range wrap(" "+l.text, w) {
				out = append(out, l.colour+part+sgrReset)
			}
		}
		return finish(out, m.height)
	}

	// The list: a heading before each group, the cursor kept in view.
	type row struct {
		text  string
		field int // -1: a heading or a blank line
	}
	var rows []row
	curRow := 0
	for i, f := range m.fields {
		if i == 0 || m.fields[i-1].Group != f.Group {
			if i > 0 {
				rows = append(rows, row{"", -1})
			}
			rows = append(rows, row{sgrBold + fit(" "+f.Group, w) + sgrReset, -1})
		}
		val, set := m.display(f)
		mark := "   "
		if i == m.cur {
			mark, curRow = " > ", len(rows)
		}
		lw := min(labelWidth+3, w/2)
		label := fit(mark+f.Label, lw)
		value := fit(" "+val, w-lw)
		switch {
		case i == m.cur:
			rows = append(rows, row{sgrReverse + label + value + sgrReset, i})
		case set:
			rows = append(rows, row{label + value, i})
		default:
			rows = append(rows, row{label + sgrDim + value + sgrReset, i})
		}
	}
	body := m.bodyHeight()
	if curRow < m.top+1 {
		m.top = max(curRow-1, 0) // keep the group heading above the first field visible
	}
	if curRow >= m.top+body {
		m.top = curRow - body + 1
	}
	m.top = max(min(m.top, len(rows)-body), 0)
	for i := m.top; i < min(m.top+body, len(rows)); i++ {
		out = append(out, rows[i].text)
	}
	for len(out) < 2+body {
		out = append(out, "")
	}

	// The footer.
	f := m.field()
	out = append(out, sgrDim+strings.Repeat("─", w)+sgrReset)
	out = append(out, two(" "+f.Key+": "+f.Help, w, "")...)
	if err := m.check(); err != nil {
		out = append(out, two(" Not ready: "+err.Error(), w, sgrYellow)...)
	} else {
		out = append(out, two(" The configuration is complete.", w, sgrGreen)...)
	}
	switch m.mode {
	case edit:
		prompt := " " + f.Label + ": "
		if f.Kind == config.Password {
			prompt = " New password: "
			if m.repeat {
				prompt = " Repeat the password: "
			}
		}
		if len([]rune(prompt)) > w/2 {
			prompt = " "
		}
		line := prompt + m.inputLine(max(w-len([]rune(prompt))-1, 1), f.Kind == config.Password)
		out = append(out, line, sgrRed+fit(" "+m.msg, w)+sgrReset,
			sgrDim+fit(" Enter accept   Esc cancel   Ctrl-U clear   empty value: back to the default", w)+sgrReset)
	case askRestart:
		question := " Saved. Restart " + m.restart + " now? [y/N]"
		if m.totpChanged {
			question += " The one-time code secret is new: add it to the authenticator app first, or the next sign-in fails."
		}
		out = append(out, two(question, w, sgrYellow)...)
		out = append(out, sgrDim+fit(" y restart now   any other key: not now", w)+sgrReset)
	case restarting:
		out = append(out, two(" Restarting "+m.restart+"…", w, sgrYellow)...)
		out = append(out, "")
	case quitting:
		out = append(out, sgrYellow+fit(" There are unsaved changes.", w)+sgrReset, "",
			sgrDim+fit(" s save and quit   d discard and quit   Esc go back", w)+sgrReset)
	default:
		colour := sgrGreen
		if strings.HasPrefix(m.msg, "Not ") || strings.HasPrefix(m.msg, "Nothing ") {
			colour = sgrRed
		}
		out = append(out, two(" "+m.msg, w, colour)...)
		out = append(out, sgrDim+fit(" ↑↓ move   Enter edit   x default   g generate   o sessions   s save   q quit", w)+sgrReset)
	}
	return finish(out, m.height)
}

// inputLine renders the text being typed in at most width cells, with the
// cursor shown in reverse video and the text scrolled to keep it visible.
func (m *Model) inputLine(width int, masked bool) string {
	text := append([]rune{}, m.buf...)
	if masked {
		for i := range text {
			text[i] = '•'
		}
	}
	text = append(text, ' ') // the cell the cursor sits on at the end
	start := 0
	if m.pos >= width {
		start = m.pos - width + 1
	}
	end := min(start+width, len(text))
	return string(text[start:m.pos]) + sgrReverse + string(text[m.pos]) + sgrReset + string(text[m.pos+1:end])
}

// fit cuts or pads s to exactly width cells (one cell per character).
func fit(s string, width int) string {
	r := []rune(s)
	if len(r) > width {
		if width < 1 {
			return ""
		}
		return string(r[:width-1]) + "…"
	}
	return s + strings.Repeat(" ", width-len(r))
}

// wrap breaks s into lines of at most width cells, at spaces where it can.
func wrap(s string, width int) []string {
	var lines []string
	r := []rune(s)
	for len(r) > width {
		cut := width
		for i := width; i > width/2; i-- {
			if r[i] == ' ' {
				cut = i
				break
			}
		}
		lines = append(lines, string(r[:cut]))
		r = append([]rune(" "), []rune(strings.TrimLeft(string(r[cut:]), " "))...)
	}
	return append(lines, string(r))
}

// two renders s on exactly two lines, cut if it needs more.
func two(s string, width int, colour string) []string {
	lines := append(wrap(s, width), "")
	if len(lines) > 3 {
		lines[1] = fit(lines[1]+strings.Repeat(" ", width), width)
	}
	return []string{colour + lines[0] + sgrReset, colour + lines[1] + sgrReset}
}

func finish(lines []string, height int) string {
	if len(lines) > height {
		lines = lines[:height]
	}
	return strings.Join(lines, "\n")
}
