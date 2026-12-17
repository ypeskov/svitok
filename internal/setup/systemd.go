package setup

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Service is what the editor needs from the service manager in order to
// offer a restart after a save. The real one is systemd (NewSystemd).
type Service interface {
	// Units returns the service units that read path as an EnvironmentFile.
	Units(path string) ([]string, error)
	// Exists reports whether a unit of this name is known.
	Exists(unit string) bool
	Restart(unit string) error
	// State reports whether the unit is running, and the last lines of its log.
	State(unit string) (active bool, log []string)
}

// NewSystemd returns the systemd of this machine, or nil if it is not
// running under systemd or systemctl is not installed.
func NewSystemd() Service {
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return nil
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return nil
	}
	return systemd{}
}

type systemd struct{}

func run(timeout time.Duration, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		if text != "" {
			return text, fmt.Errorf("%s: %s", name, text)
		}
		return text, fmt.Errorf("%s: %w", name, err)
	}
	return text, nil
}

func (systemd) Units(path string) ([]string, error) {
	// Every installed service, loaded or not: a unit that is stopped is
	// still the one to start.
	list, err := run(20*time.Second, "systemctl", "list-unit-files", "--type=service", "--no-legend", "--plain")
	if err != nil {
		return nil, err
	}
	args := []string{"show", "-p", "Id", "-p", "EnvironmentFiles", "--"}
	for _, line := range strings.Split(list, "\n") {
		// Templates (name@.service) cannot be shown without an instance.
		if f := strings.Fields(line); len(f) > 0 && !strings.Contains(f[0], "@.") {
			args = append(args, f[0])
		}
	}
	if len(args) == 6 {
		return nil, nil
	}
	out, err := run(20*time.Second, "systemctl", args...)
	if err != nil {
		return nil, err
	}
	return unitsReading(out, path), nil
}

// unitsReading picks, from the output of `systemctl show -p Id -p
// EnvironmentFiles UNIT...`, the units that have path among their
// environment files. The output is one block per unit, blocks separated
// by blank lines:
//
//	Id=svitok.service
//	EnvironmentFiles=/etc/svitok/env (ignore_errors=no)
func unitsReading(show, path string) []string {
	want := resolved(path)
	found := map[string]bool{}
	for _, block := range strings.Split(show, "\n\n") {
		id, reads := "", false
		for _, line := range strings.Split(block, "\n") {
			key, value, _ := strings.Cut(strings.TrimSpace(line), "=")
			switch key {
			case "Id":
				id = value
			case "EnvironmentFiles":
				if i := strings.LastIndex(value, " ("); i >= 0 {
					value = value[:i]
				}
				reads = reads || (filepath.IsAbs(value) && resolved(value) == want)
			}
		}
		if id != "" && reads {
			found[id] = true
		}
	}
	units := make([]string, 0, len(found))
	for id := range found {
		units = append(units, id)
	}
	sort.Strings(units)
	return units
}

// resolved is a path in one spelling: absolute, clean, symbolic links followed.
func resolved(path string) string {
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return filepath.Clean(path)
}

func (systemd) Exists(unit string) bool {
	out, err := run(10*time.Second, "systemctl", "show", "-p", "LoadState", "--value", "--", unit)
	return err == nil && out == "loaded"
}

func (systemd) Restart(unit string) error {
	_, err := run(90*time.Second, "systemctl", "restart", "--", unit)
	return err
}

func (systemd) State(unit string) (bool, []string) {
	state, _ := run(10*time.Second, "systemctl", "is-active", "--", unit)
	var log []string
	if out, err := run(10*time.Second, "journalctl", "-u", unit, "-n", "8", "--no-pager", "-o", "cat"); err == nil && out != "" {
		log = strings.Split(out, "\n")
	}
	return state == "active", log
}

// unitName completes a name given without a suffix, as systemctl does.
func unitName(name string) string {
	if name != "" && !strings.Contains(name, ".") {
		return name + ".service"
	}
	return name
}
