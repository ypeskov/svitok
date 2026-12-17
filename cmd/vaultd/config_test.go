package main

import (
	"errors"
	"strings"
	"testing"
)

func TestSettingsTarget(t *testing.T) {
	home := func() (string, error) { return "/home/u/.config", nil }
	for name, c := range map[string]struct {
		args       []string
		euid       int
		path, unit string
	}{
		"no arguments":         {nil, 1000, "/home/u/.config/svitok/env", ""},
		"a file":               {[]string{"/etc/svitok/env"}, 1000, "/etc/svitok/env", ""},
		"root with a file":     {[]string{"/etc/svitok/env"}, 0, "/etc/svitok/env", ""},
		"unit before the file": {[]string{"--unit", "svitok", "/etc/svitok/env"}, 0, "/etc/svitok/env", "svitok"},
		"unit after the file":  {[]string{"/etc/svitok/env", "--unit=svitok.service"}, 0, "/etc/svitok/env", "svitok.service"},
		"unit without a file":  {[]string{"--unit", "svitok"}, 1000, "/home/u/.config/svitok/env", "svitok"},
	} {
		path, unit, err := settingsTarget(c.args, c.euid, home)
		if err != nil || path != c.path || unit != c.unit {
			t.Errorf("%s: %q, %q, %v", name, path, unit, err)
		}
	}

	// Root without a file would edit /root/.config/svitok/env, which no
	// service reads: refused, with the usual path named.
	for _, args := range [][]string{nil, {"--unit", "svitok"}} {
		path, _, err := settingsTarget(args, 0, func() (string, error) { return "/root/.config", nil })
		if err == nil || path != "" || !strings.Contains(err.Error(), "vaultd config /etc/svitok/env") {
			t.Errorf("root, %v: %q, %v", args, path, err)
		}
	}
	for name, args := range map[string][]string{
		"two files":             {"a", "b"},
		"unit without a name":   {"/etc/svitok/env", "--unit"},
		"unit with empty name":  {"--unit=", "/etc/svitok/env"},
		"unknown option":        {"--restart", "/etc/svitok/env"},
		"unknown short option":  {"-x"},
		"empty name after unit": {"--unit", ""},
	} {
		if path, unit, err := settingsTarget(args, 1000, home); err == nil {
			t.Errorf("%s: accepted as %q, %q", name, path, unit)
		}
	}
	if _, _, err := settingsTarget(nil, 1000, func() (string, error) { return "", errors.New("$HOME is not defined") }); err == nil || !strings.Contains(err.Error(), "vaultd config FILE") {
		t.Errorf("no configuration directory: %v", err)
	}
}
