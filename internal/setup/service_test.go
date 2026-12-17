package setup

import (
	"errors"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/makiuchi-d/gozxing"
	"github.com/makiuchi-d/gozxing/qrcode"

	"github.com/ypeskov/svitok/internal/auth"
)

// fakeService stands in for systemd.
type fakeService struct {
	units      []string
	unitsErr   error
	known      map[string]bool
	restartErr error
	active     bool
	log        []string
	calls      []string
}

func (f *fakeService) Units(path string) ([]string, error) {
	f.calls = append(f.calls, "units "+path)
	return f.units, f.unitsErr
}
func (f *fakeService) Exists(unit string) bool {
	f.calls = append(f.calls, "exists "+unit)
	return f.known[unit]
}
func (f *fakeService) Restart(unit string) error {
	f.calls = append(f.calls, "restart "+unit)
	return f.restartErr
}
func (f *fakeService) State(unit string) (bool, []string) {
	f.calls = append(f.calls, "state "+unit)
	return f.active, f.log
}

func (f *fakeService) restarts() int {
	n := 0
	for _, c := range f.calls {
		if strings.HasPrefix(c, "restart ") {
			n++
		}
	}
	return n
}

// served opens the editor as it runs on a server: with a service manager,
// as root or not, and a configuration that is complete but not saved.
func served(t *testing.T, svc *fakeService, root bool, unit string) *fixture {
	t.Helper()
	fx := open(t, "")
	fx.m.UseService(svc, root, unit)
	fx.m.pause = func() { svc.calls = append(svc.calls, "pause") }
	fx.fillDev()
	return fx
}

// work does what the terminal loop does between two redraws.
func (fx *fixture) work() {
	if f := fx.m.Pending(); f != nil {
		f()
	}
}

func TestRestartOfferedAndDone(t *testing.T) {
	svc := &fakeService{units: []string{"svitok.service"}, active: true, log: []string{`level=INFO msg=listening addr=127.0.0.1:3000`}}
	fx := served(t, svc, true, "")
	fx.typ("s")
	if fx.m.mode != askRestart || !strings.Contains(fx.screen(), "Restart svitok.service now? [y/N]") {
		t.Fatalf("no question after a save:\n%s", fx.screen())
	}
	if strings.Contains(fx.screen(), "authenticator") {
		t.Error("a warning about the one-time code secret, which did not change")
	}
	if !strings.Contains(fx.saved(), "VAULT_ROOT=") {
		t.Error("the file was not written before the question")
	}
	if got := strings.Join(svc.calls, "; "); got != "units "+fx.path {
		t.Errorf("calls before the answer: %s", got)
	}
	fx.typ("y")
	if fx.m.mode != restarting || !strings.Contains(fx.screen(), "Restarting svitok.service") || svc.restarts() != 0 {
		t.Fatalf("the screen must say that a restart is under way before it starts:\n%s", fx.screen())
	}
	fx.typ("yy") // impatience is not a second restart
	fx.work()
	if got := strings.Join(svc.calls[1:], "; "); got != "restart svitok.service; pause; state svitok.service" {
		t.Errorf("calls: %s", got)
	}
	s := fx.screen()
	if fx.m.mode != info || !strings.Contains(s, "svitok.service was restarted and is running") || !strings.Contains(s, "msg=listening addr=127.0.0.1:3000") {
		t.Errorf("the result:\n%s", s)
	}
	fx.press(KeyEnter)
	if fx.m.mode != browse || fx.m.Done() {
		t.Error("the editor did not come back")
	}
	if !strings.Contains(fx.m.ExitNote(), "restarted svitok.service") {
		t.Errorf("exit note %q", fx.m.ExitNote())
	}
}

func TestRestartDeclined(t *testing.T) {
	for _, key := range []Key{{Type: KeyRune, Rune: 'n'}, {Type: KeyEnter}, {Type: KeyEsc}, {Type: KeyRune, Rune: 's'}} {
		svc := &fakeService{units: []string{"svitok.service"}, active: true}
		fx := served(t, svc, true, "")
		fx.typ("s")
		fx.m.Key(key)
		fx.work()
		if svc.restarts() != 0 || fx.m.mode != browse || !strings.Contains(fx.m.msg, "restart it to apply") {
			t.Errorf("key %+v: restarts %d, mode %v, message %q", key, svc.restarts(), fx.m.mode, fx.m.msg)
		}
		if !strings.Contains(fx.m.ExitNote(), "restart it to apply") {
			t.Errorf("exit note %q", fx.m.ExitNote())
		}
	}
}

func TestRestartThatFails(t *testing.T) {
	svc := &fakeService{units: []string{"svitok.service"}, active: false, log: []string{`level=ERROR msg=fatal err="VAULT_ROOT: no such directory"`}}
	fx := served(t, svc, true, "")
	fx.typ("sy")
	fx.work()
	if s := fx.screen(); !strings.Contains(s, "svitok.service was restarted but is NOT running") || !strings.Contains(s, "no such directory") {
		t.Errorf("a service that did not come up:\n%s", s)
	}
	if strings.Contains(fx.m.ExitNote(), "and restarted") {
		t.Errorf("exit note %q", fx.m.ExitNote())
	}

	svc = &fakeService{units: []string{"svitok.service"}, restartErr: errors.New("systemctl: Access denied"), log: []string{"older line"}}
	fx = served(t, svc, true, "")
	fx.typ("sy")
	fx.work()
	if s := fx.screen(); !strings.Contains(s, "Restarting svitok.service failed: systemctl: Access denied") {
		t.Errorf("a restart that was refused:\n%s", s)
	}
	for _, c := range svc.calls {
		if c == "pause" {
			t.Error("waited for a restart that did not happen")
		}
	}
}

// When the question is not asked, and what is said instead.
func TestRestartNotOffered(t *testing.T) {
	one := []string{"svitok.service"}
	for name, c := range map[string]struct {
		svc   *fakeService
		none  bool // no service manager at all
		root  bool
		unit  string
		want  string
		quiet bool // the service manager must not even be asked
	}{
		"not root":                  {svc: &fakeService{units: one}, root: false, want: "restart it to apply", quiet: true},
		"no service manager":        {none: true, root: true, want: "restart it to apply"},
		"no unit reads the file":    {svc: &fakeService{}, root: true, want: "No service reads this file"},
		"several units read it":     {svc: &fakeService{units: []string{"a.service", "b.service"}}, root: true, want: "Several services read this file (a.service, b.service)"},
		"the lookup failed":         {svc: &fakeService{unitsErr: errors.New("systemctl: timed out")}, root: true, want: "systemctl: timed out"},
		"a named unit that is not":  {svc: &fakeService{units: one}, root: true, unit: "nope", want: "There is no service nope.service"},
		"not root with a unit name": {svc: &fakeService{known: map[string]bool{"svitok.service": true}}, root: false, unit: "svitok", want: "restart it to apply", quiet: true},
	} {
		fx := open(t, "")
		if !c.none {
			fx.m.UseService(c.svc, c.root, c.unit)
		}
		fx.fillDev()
		fx.typ("s")
		if fx.m.mode != browse || !strings.Contains(fx.m.msg, c.want) || !strings.HasPrefix(fx.m.msg, "Saved") {
			t.Errorf("%s: mode %v, message %q", name, fx.m.mode, fx.m.msg)
		}
		if !strings.Contains(fx.saved(), "VAULT_ROOT=") {
			t.Errorf("%s: not saved", name)
		}
		// The whole message is on the screen of an ordinary terminal.
		fx.m.Resize(100, 30)
		if s := strings.Join(strings.Fields(fx.screen()), " "); !strings.Contains(s, strings.TrimPrefix(fx.m.msg, "Saved")) {
			t.Errorf("%s: the message is cut:\n%s", name, fx.screen())
		}
		fx.typ("y")
		fx.work()
		if c.svc != nil && (c.svc.restarts() != 0 || c.quiet && len(c.svc.calls) != 0) {
			t.Errorf("%s: calls %v", name, c.svc.calls)
		}
	}
}

func TestRestartOfNamedUnit(t *testing.T) {
	// --unit names the service; the file is not looked up, and several
	// units reading it do not matter.
	svc := &fakeService{units: []string{"a.service", "b.service"}, known: map[string]bool{"svitok.service": true}, active: true}
	fx := served(t, svc, true, "svitok")
	fx.typ("s")
	if fx.m.mode != askRestart || !strings.Contains(fx.screen(), "Restart svitok.service now?") {
		t.Fatalf("screen:\n%s", fx.screen())
	}
	fx.typ("y")
	fx.work()
	if got := strings.Join(svc.calls, "; "); got != "exists svitok.service; restart svitok.service; pause; state svitok.service" {
		t.Errorf("calls: %s", got)
	}
}

// A file saved over a failed check is never followed by a restart: the
// server would not come up.
func TestNoRestartAfterAForcedSave(t *testing.T) {
	svc := &fakeService{units: []string{"svitok.service"}, active: true}
	fx := served(t, svc, true, "")
	fx.set("LISTEN_ADDR", "0.0.0.0:3000")
	fx.typ("s")
	if fx.m.mode != browse || len(svc.calls) != 0 {
		t.Fatalf("a refused save: mode %v, calls %v", fx.m.mode, svc.calls)
	}
	fx.typ("s")
	if !strings.Contains(fx.saved(), "LISTEN_ADDR=0.0.0.0:3000") {
		t.Fatal("not saved on the second s")
	}
	if fx.m.mode != browse || !strings.Contains(fx.m.msg, "no restart is offered: the server would not start") || !strings.Contains(fx.m.msg, "loopback") {
		t.Errorf("mode %v, message %q", fx.m.mode, fx.m.msg)
	}
	fx.typ("y")
	fx.work()
	if len(svc.calls) != 0 {
		t.Errorf("calls %v", svc.calls)
	}
	// Once the configuration is right again, the offer is back.
	fx.set("LISTEN_ADDR", "")
	fx.typ("s")
	if fx.m.mode != askRestart {
		t.Errorf("mode %v, message %q", fx.m.mode, fx.m.msg)
	}
}

// A new one-time code secret must reach the authenticator app before the
// restart, or the next sign-in fails.
func TestRestartWarnsAboutANewTOTPSecret(t *testing.T) {
	svc := &fakeService{units: []string{"svitok.service"}, active: true}
	fx := open(t, "")
	fx.m.UseService(svc, true, "")
	fx.m.pause = func() {}
	fx.set("VAULT_ROOT", fx.vault)
	fx.set("VAULT_SAFETY_DIR", filepath.Join(fx.dir, "safety"))
	fx.set("VAULT_STATE_DIR", filepath.Join(fx.dir, "state"))
	hash, err := auth.HashPassword("correct horse")
	if err != nil {
		t.Fatal(err)
	}
	fx.m.vals["VAULT_PASSWORD_HASH"] = hash
	warned := func() bool {
		s := strings.Join(strings.Fields(fx.screen()), " ")
		return strings.Contains(s, "one-time code secret is new") && strings.Contains(s, "authenticator app first")
	}

	fx.goTo("VAULT_TOTP_SECRET")
	fx.typ("g")
	fx.press(KeyEnter)
	fx.typ("s")
	if fx.m.mode != askRestart || !warned() {
		t.Fatalf("no warning with a new secret:\n%s", fx.screen())
	}
	// Declined: the running server still has the old secret, so the next
	// offer warns again, whatever was changed meanwhile.
	fx.typ("n")
	fx.set("VAULT_RESCAN", "45s")
	fx.typ("s")
	if fx.m.mode != askRestart || !warned() {
		t.Fatalf("the warning was forgotten:\n%s", fx.screen())
	}
	fx.typ("y")
	fx.work()
	fx.press(KeyEnter)
	// Restarted: the server has it now.
	fx.set("VAULT_RESCAN", "50s")
	fx.typ("s")
	if fx.m.mode != askRestart || warned() {
		t.Fatalf("a warning about a secret the server already has:\n%s", fx.screen())
	}
	fx.typ("n")
	// A secret typed in, not generated, is a new one as well.
	fx.set("VAULT_TOTP_SECRET", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP")
	fx.typ("s")
	if !warned() {
		t.Errorf("no warning for a typed secret:\n%s", fx.screen())
	}
}

func TestSaveAndQuitAsksBeforeLeaving(t *testing.T) {
	svc := &fakeService{units: []string{"svitok.service"}, active: true}
	fx := served(t, svc, true, "")
	fx.typ("qs")
	if fx.m.Done() || fx.m.mode != askRestart {
		t.Fatalf("done %v, mode %v", fx.m.Done(), fx.m.mode)
	}
	fx.typ("n")
	if !fx.m.Done() || svc.restarts() != 0 {
		t.Errorf("declined: done %v, restarts %d", fx.m.Done(), svc.restarts())
	}

	fx = served(t, svc, true, "")
	fx.typ("qsy")
	fx.work()
	if fx.m.Done() || fx.m.mode != info {
		t.Fatalf("the result must be read before leaving: done %v, mode %v", fx.m.Done(), fx.m.mode)
	}
	fx.press(KeyEnter)
	if !fx.m.Done() || svc.restarts() != 1 {
		t.Errorf("done %v, restarts %d", fx.m.Done(), svc.restarts())
	}
}

func TestUnitsReading(t *testing.T) {
	dir := t.TempDir()
	env := filepath.Join(dir, "etc", "svitok", "env")
	if err := os.MkdirAll(filepath.Dir(env), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(env, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link-to-env")
	if err := os.Symlink(env, link); err != nil {
		t.Fatal(err)
	}
	spaced := filepath.Join(dir, "my settings (old)")
	// As printed by `systemctl show -p Id -p EnvironmentFiles a b c ...`.
	show := strings.Join([]string{
		"Id=ssh.service\nEnvironmentFiles=/etc/default/ssh (ignore_errors=yes)",
		"Id=svitok.service\nEnvironmentFiles=" + env + " (ignore_errors=no)",
		"Id=plain.service",
		"Id=two.service\nEnvironmentFiles=/etc/default/two (ignore_errors=yes)\nEnvironmentFiles=" + filepath.Dir(env) + "/../svitok/env (ignore_errors=no)",
		"Id=other.service\nEnvironmentFiles=" + env + ".bak (ignore_errors=no)",
		"Id=dir.service\nEnvironmentFiles=" + filepath.Dir(env) + " (ignore_errors=no)",
		"Id=spaced.service\nEnvironmentFiles=" + spaced + " (ignore_errors=no)",
		"Id=relative.service\nEnvironmentFiles=env (ignore_errors=no)",
		"Id=svitok.service\nEnvironmentFiles=" + env + " (ignore_errors=no)", // named twice
	}, "\n\n") + "\n"
	for path, want := range map[string]string{
		env:                        "svitok.service two.service",
		link:                       "svitok.service two.service", // the file under another name
		"/etc/default/ssh":         "ssh.service",
		spaced:                     "spaced.service",
		env + ".bak":               "other.service",
		filepath.Join(dir, "none"): "",
		"env":                      "",
	} {
		if got := strings.Join(unitsReading(show, path), " "); got != want {
			t.Errorf("%s: units %q, want %q", path, got, want)
		}
	}
	if got := unitsReading("", env); len(got) != 0 {
		t.Errorf("empty output: %v", got)
	}
	for in, want := range map[string]string{"svitok": "svitok.service", "svitok.service": "svitok.service", "a.socket": "a.socket", "": ""} {
		if got := unitName(in); got != want {
			t.Errorf("unitName(%q) = %q", in, got)
		}
	}
}

// decodeQR reads the code back from what is printed on the terminal, with
// an independent decoder (a port of ZXing).
func decodeQR(t *testing.T, lines []string) string {
	t.Helper()
	const scale = 4
	var rows [][]bool // true: dark
	for _, line := range lines {
		if !strings.HasPrefix(line, "\x1b[97;40m") {
			t.Fatalf("a line without its colours: %q", line)
		}
		var top, bottom []bool
		for _, r := range ansi.ReplaceAllString(line, "") {
			switch r {
			case '█':
				top, bottom = append(top, false), append(bottom, false)
			case '▀':
				top, bottom = append(top, false), append(bottom, true)
			case '▄':
				top, bottom = append(top, true), append(bottom, false)
			case ' ':
				top, bottom = append(top, true), append(bottom, true)
			default:
				t.Fatalf("unexpected character %q", r)
			}
		}
		rows = append(rows, top, bottom)
	}
	img := image.NewGray(image.Rect(0, 0, len(rows[0])*scale, len(rows)*scale))
	for y, row := range rows {
		for x, dark := range row {
			c := color.Gray{Y: 255}
			if dark {
				c.Y = 0
			}
			for dy := range scale {
				for dx := range scale {
					img.SetGray(x*scale+dx, y*scale+dy, c)
				}
			}
		}
	}
	bmp, err := gozxing.NewBinaryBitmapFromImage(img)
	if err != nil {
		t.Fatal(err)
	}
	// The image is nothing but the code and its quiet zone. Without this
	// hint the finder-pattern detector misses about one 49-module code in
	// ten, although every module is right.
	hints := map[gozxing.DecodeHintType]interface{}{gozxing.DecodeHintType_PURE_BARCODE: true}
	res, err := qrcode.NewQRCodeReader().Decode(bmp, hints)
	if err != nil {
		t.Fatalf("the code cannot be read: %v", err)
	}
	return res.GetText()
}

func TestQRCodeIsReadable(t *testing.T) {
	secret, err := auth.NewTOTPSecret()
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{auth.TOTPURI(secret, "owner"), auth.TOTPURI(secret, "somebody with a long name@example.org"), "x"} {
		lines, width, err := QRLines(text)
		if err != nil {
			t.Fatal(err)
		}
		for _, l := range lines {
			if n := len([]rune(ansi.ReplaceAllString(l, ""))); n != width {
				t.Fatalf("a line of %d cells, width %d", n, width)
			}
		}
		// Four modules of margin on every side, as the standard asks.
		for _, l := range []string{lines[0], lines[1], lines[len(lines)-2]} {
			if strings.Trim(ansi.ReplaceAllString(l, ""), "█") != "" {
				t.Errorf("no margin: %q", l)
			}
		}
		if got := decodeQR(t, lines); got != text {
			t.Errorf("decoded %q, want %q", got, text)
		}
	}
}

// The screen after `g` on the one-time code secret shows a code that
// holds the address, when there is room, and says so when there is not.
func TestTOTPScreenHasAQRCode(t *testing.T) {
	fx := open(t, "")
	fx.m.Resize(100, 50)
	fx.goTo("VAULT_TOTP_SECRET")
	fx.typ("g")
	secret := fx.m.vals["VAULT_TOTP_SECRET"]
	var code []string
	for _, l := range strings.Split(fx.m.View(), "\n") {
		if i := strings.Index(l, "\x1b[97;40m"); i >= 0 {
			code = append(code, l[i:])
		}
	}
	if len(code) == 0 {
		t.Fatalf("no QR code on the screen:\n%s", fx.screen())
	}
	if got := decodeQR(t, code); got != auth.TOTPURI(secret, "owner") {
		t.Errorf("the code holds %q", got)
	}
	if s := fx.screen(); !strings.Contains(s, secret) || !strings.Contains(s, "otpauth://totp/") {
		t.Errorf("the secret and the address are not on the screen:\n%s", s)
	}

	// Too small a window: no half of a code, but the secret and a hint.
	for _, size := range [][2]int{{80, 24}, {40, 60}} {
		fx.m.Resize(size[0], size[1])
		s := fx.m.View()
		if strings.Contains(s, "\x1b[97;40m") {
			t.Errorf("%v: a code that does not fit was drawn", size)
		}
		plain := fx.screen()
		if !strings.Contains(plain, secret) || !strings.Contains(plain, "No room for the QR code") {
			t.Errorf("%v:\n%s", size, plain)
		}
		for _, l := range strings.Split(plain, "\n") {
			if len([]rune(l)) > size[0] {
				t.Errorf("%v: a line of %d cells", size, len([]rune(l)))
			}
		}
	}
	fx.m.Resize(100, 50)
	fx.press(KeyEnter)
	if strings.Contains(fx.m.View(), "\x1b[97;40m") {
		t.Error("the code stays on the screen")
	}
	// The development token has no code to scan.
	fx.goTo("VAULT_DEV_TOKEN")
	fx.typ("g")
	if strings.Contains(fx.m.View(), "\x1b[97;40m") {
		t.Error("a QR code for the development token")
	}
}
