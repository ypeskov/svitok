package setup

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/config"
)

// SessionStore says where the server configured by lookup keeps its
// sessions, and how long one lives after its last use.
func SessionStore(lookup func(key string) (string, bool)) (dir string, idle time.Duration, err error) {
	dir, idle, err = config.SessionSettings(lookup)
	if err == nil && dir == "" {
		err = errors.New("VAULT_STATE_DIR is not set: the server keeps its sessions in memory only, and a restart ends them all")
	}
	return dir, idle, err
}

// SessionLines describes the open sessions, for the terminal.
func SessionLines(list []auth.SessionInfo, dir string, idle time.Duration) []string {
	var out []string
	switch len(list) {
	case 0:
		out = append(out, "No open sessions in "+dir+".")
	case 1:
		out = append(out, "1 open session in "+dir+".")
	default:
		out = append(out, fmt.Sprintf("%d open sessions in %s.", len(list), dir))
	}
	out = append(out, "A session ends "+idleText(idle)+" after its last use; the last use is known to within an hour.")
	if len(list) == 0 {
		return out
	}
	const layout = "2006-01-02 15:04"
	out = append(out, "", fmt.Sprintf("%-8s  %-16s  %-16s  %-16s  %-8s  %-15s  %s", "ID", "SIGNED IN", "LAST USED", "ENDS", "METHOD", "FROM", "BROWSER"))
	for _, s := range list {
		from := s.LastClient
		if from == "" {
			from = s.Client
		}
		if from == "" {
			from = "-"
		}
		agent := s.Agent
		if agent == "" {
			agent = "-"
		}
		out = append(out, fmt.Sprintf("%-8s  %-16s  %-16s  %-16s  %-8s  %-15s  %s", printable(s.ID),
			s.Created.Local().Format(layout), s.LastSeen.Local().Format(layout), s.Ends.Local().Format(layout),
			printable(s.Method), printable(from), printable(agent)))
	}
	return out
}

// printable drops what is not a printable character: the state file
// belongs to the service user, and its text goes to root's terminal.
func printable(s string) string {
	return strings.Map(func(r rune) rune {
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, s)
}

// EndedText says how many sessions RevokeAll ended; -1: not known.
func EndedText(n int) string {
	if n < 0 {
		return "every session (the state file could not be read to count them)"
	}
	return fmt.Sprintf("%d session(s)", n)
}

// idleText writes 168h as "7 days".
func idleText(d time.Duration) string {
	if d%(24*time.Hour) == 0 {
		if n := int(d / (24 * time.Hour)); n == 1 {
			return "1 day"
		} else {
			return fmt.Sprintf("%d days", n)
		}
	}
	return strings.TrimSuffix(strings.TrimSuffix(d.String(), "0s"), "0m")
}

// --- the sessions screen of the settings editor ----------------------------

// sessionLookup reads the settings as saved: the running server uses
// those, not what is being edited.
func (m *Model) sessionLookup(key string) (string, bool) { return m.file.Lookup(key) }

// openSessions shows the sessions screen.
func (m *Model) openSessions() {
	m.mode, m.sessErr, m.sessions, m.confirmEnd = sessionsScreen, nil, nil, false
	dir, idle, err := SessionStore(m.sessionLookup)
	if err != nil {
		m.sessErr = err
		return
	}
	m.sessDir, m.sessIdle = dir, idle
	m.sessions, m.sessErr = auth.ListSessions(dir, idle, time.Now())
}

func (m *Model) sessionsKey(k Key) {
	switch {
	case m.confirmEnd && k.Type == KeyRune && (k.Rune == 'y' || k.Rune == 'Y'):
		m.confirmEnd = false
		n, err := auth.RevokeAll(m.sessDir, m.sessIdle, time.Now())
		m.mode, m.infoQR = info, ""
		if err != nil {
			m.info = []string{"The sessions were not ended: " + err.Error()}
			return
		}
		m.info = []string{
			"Ended " + EndedText(n) + ". The running server refuses them from their next request on;",
			"open tabs and installed apps go to the sign-in screen. No restart is needed.",
		}
	case m.confirmEnd:
		m.confirmEnd = false
	case k.Type == KeyRune && k.Rune == 'E' && m.sessErr == nil && len(m.sessions) > 0:
		m.confirmEnd = true
	case k.Type == KeyRune && k.Rune == 'r':
		m.openSessions()
	default:
		m.mode = browse
	}
}

// sessionLine is one line of the sessions screen.
type sessionLine struct {
	text   string
	colour string
	cut    bool // a table row: cut to the width rather than wrapped
}

func (m *Model) sessionsLines() []sessionLine {
	var out []sessionLine
	if m.sessErr != nil {
		out = append(out, sessionLine{text: "Sessions: " + m.sessErr.Error(), colour: sgrRed})
	} else {
		for i, l := range SessionLines(m.sessions, m.sessDir, m.sessIdle) {
			out = append(out, sessionLine{text: l, cut: i >= 3})
		}
	}
	out = append(out, sessionLine{})
	switch {
	case m.confirmEnd:
		out = append(out, sessionLine{text: fmt.Sprintf("End all %d session(s), on every device? Everyone has to sign in again. [y/N]", len(m.sessions)), colour: sgrYellow})
	case m.sessErr == nil && len(m.sessions) > 0:
		out = append(out, sessionLine{text: "E end all sessions   r refresh   any other key: back", colour: sgrDim})
	default:
		out = append(out, sessionLine{text: "r refresh   any other key: back", colour: sgrDim})
	}
	return out
}
