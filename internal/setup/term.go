package setup

import (
	"errors"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"golang.org/x/term"
)

// Run edits the settings file at path on the terminal behind in and out,
// until the editor is closed. unit, if not empty, names the service to
// offer a restart of after a save; otherwise it is found from the file.
func Run(path, unit string, in, out *os.File) error {
	if !term.IsTerminal(int(in.Fd())) || !term.IsTerminal(int(out.Fd())) {
		return errors.New("the settings editor needs a terminal; the settings file can also be edited by hand")
	}
	m, err := New(path)
	if err != nil {
		return err
	}
	// A restart is offered only where it can be done: as root, under systemd.
	if svc := NewSystemd(); svc != nil {
		m.UseService(svc, os.Geteuid() == 0, unit)
	}
	state, err := term.MakeRaw(int(in.Fd()))
	if err != nil {
		return err
	}
	// Alternate screen, cursor hidden; both undone on the way out.
	out.WriteString("\x1b[?1049h\x1b[?25l")
	defer func() {
		out.WriteString("\x1b[?25h\x1b[?1049l")
		term.Restore(int(in.Fd()), state)
		if note := m.ExitNote(); note != "" {
			out.WriteString(note + "\n")
		}
	}()

	sig := make(chan os.Signal, 4)
	signal.Notify(sig, syscall.SIGWINCH, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(sig)

	input := make(chan []byte)
	readErr := make(chan error, 1)
	go func() {
		for {
			buf := make([]byte, 256)
			n, err := in.Read(buf)
			if n > 0 {
				input <- buf[:n]
			}
			if err != nil {
				readErr <- err
				return
			}
		}
	}()

	draw := func() {
		if w, h, err := term.GetSize(int(out.Fd())); err == nil {
			m.Resize(w, h)
		}
		// Home, each line followed by "erase to end of line", then "erase below".
		out.WriteString("\x1b[H" + strings.ReplaceAll(m.View(), "\n", "\x1b[K\r\n") + "\x1b[K\x1b[J")
	}
	var pending []byte
	for !m.Done() {
		draw()
		if work := m.Pending(); work != nil {
			work()
			continue
		}
		// A lone Esc and the start of an arrow key look the same; what
		// tells them apart is whether more bytes follow at once.
		var timeout <-chan time.Time
		if len(pending) > 0 {
			timeout = time.After(50 * time.Millisecond)
		}
		var keys []Key
		select {
		case chunk := <-input:
			keys, pending = decodeKeys(append(pending, chunk...), false)
		case <-timeout:
			keys, pending = decodeKeys(pending, true)
		case s := <-sig:
			if s != syscall.SIGWINCH {
				return nil
			}
		case err := <-readErr:
			return err
		}
		for _, k := range keys {
			if m.Key(k); m.Done() {
				break
			}
		}
	}
	return nil
}
