package setup

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/ypeskov/svitok/internal/auth"
)

// The sessions screen shows how many sessions are open and ends them all
// after a confirmation; the running server's sessions end with it.
func TestSessionsScreen(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "state")
	server, err := auth.New(auth.Options{DevToken: "0123456789abcdef01234567", StateDir: state})
	if err != nil {
		t.Fatal(err)
	}
	a, _ := server.NewClientSession("dev", "Phone/1", "203.0.113.9")
	b, _ := server.NewSession("dev", "Laptop/2")
	fx := open(t, "VAULT_STATE_DIR="+state+"\n")

	fx.typ("o")
	s := fx.screen()
	if fx.m.mode != sessionsScreen || !strings.Contains(s, "2 open sessions in "+state) ||
		!strings.Contains(s, "Phone/1") || !strings.Contains(s, "203.0.113.9") || !strings.Contains(s, "7 days after its last use") {
		t.Fatalf("sessions screen:\n%s", s)
	}

	// E asks first; anything but y keeps them.
	fx.typ("E")
	if !strings.Contains(fx.screen(), "End all 2 session(s)") {
		t.Fatalf("no confirmation:\n%s", fx.screen())
	}
	fx.typ("n")
	if fx.m.mode != sessionsScreen || !server.Valid(a) {
		t.Fatal("a refused confirmation ended the sessions")
	}

	fx.typ("Ey")
	if fx.m.mode != info || !strings.Contains(fx.screen(), "Ended 2 session(s)") {
		t.Fatalf("after ending:\n%s", fx.screen())
	}
	if server.Valid(a) || server.Valid(b) {
		t.Fatal("the server still accepts a session")
	}
	fx.typ(" ") // back to the list
	fx.typ("o")
	if s := fx.screen(); !strings.Contains(s, "No open sessions") || strings.Contains(s, "E end all") {
		t.Fatalf("after ending, again:\n%s", s)
	}
	fx.typ("q")
	if fx.m.mode != browse || fx.m.Done() {
		t.Fatal("a key other than E or r must go back to the list, not quit")
	}
}

func TestSessionsScreenWithoutStateDir(t *testing.T) {
	fx := open(t, "VAULT_DEV_TOKEN=0123456789abcdef01234567\n")
	fx.typ("o")
	if s := fx.screen(); !strings.Contains(s, "VAULT_STATE_DIR is not set") || strings.Contains(s, "E end all") {
		t.Fatalf("screen:\n%s", s)
	}
}

// A retired setting left in the file is dropped at the next save.
func TestSaveDropsRetiredSettings(t *testing.T) {
	fx := open(t, "VAULT_SESSION_MAX=720h\nVAULT_SESSION_IDLE=200h\n")
	fx.fillDev()
	fx.typ("s")
	if got := fx.saved(); strings.Contains(got, "VAULT_SESSION_MAX") || !strings.Contains(got, "VAULT_SESSION_IDLE=200h") {
		t.Fatalf("saved:\n%s", got)
	}
}

// Text from the state file cannot drive root's terminal.
func TestSessionLinesArePrintable(t *testing.T) {
	lines := SessionLines([]auth.SessionInfo{{ID: "ab", Session: auth.Session{Agent: "X\x1b]0;PWNED\x07\x1b[2J", Method: "dev\r"}}}, "/s", 0)
	if s := strings.Join(lines, "\n"); strings.ContainsAny(s, "\x1b\x07\r") || !strings.Contains(s, "PWNED") {
		t.Fatalf("%q", s)
	}
}
