package search

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/text/unicode/norm"

	"github.com/ypeskov/svitok/internal/vault"
)

func open(t *testing.T, files map[string]string) *Searcher {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	for p, c := range files {
		full := filepath.Join(root, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "safety"), Excluded: []string{"Assistant/logs", "Assistant/mbox", ".obsidian", ".trash"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	return New(v)
}

func TestSearch(t *testing.T) {
	nfd := norm.NFD.String("Йогурт")
	s := open(t, map[string]string{
		"Кухня/" + nfd + ".md":     "Закваска и молоко\nДержать 8 часов\n",
		"Кухня/Борщ.md":            "Свёкла, капуста\nмолоко не нужно\n",
		"Dev/Setup.md":             "install GO toolchain\r\nsecond line\r\n",
		"Assistant/logs/chat.md":   "молоко SECRET_MARKER\n",
		".obsidian/workspace.md":   "молоко\n",
		"Dev/big.json":             "молоко",
		"Dev/молоко в названии.md": "ничего\n",
	})
	hits, err := s.Search("МОЛОКО")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 3 {
		t.Fatalf("want 3 hits, got %+v", hits)
	}
	if !hits[0].NameMatch || hits[0].Path != "Dev/молоко в названии.md" {
		t.Errorf("name match must come first: %+v", hits[0])
	}
	for _, h := range hits {
		if filepath.Dir(h.Path) == "Assistant/logs" || h.Path == "Dev/big.json" {
			t.Errorf("leaked %s", h.Path)
		}
	}

	// An NFC query finds an NFD file name; all terms must match.
	hits, _ = s.Search("йогурт закваска")
	if len(hits) != 1 || hits[0].Snippets[0].Line != 1 {
		t.Fatalf("NFD name + content: %+v", hits)
	}
	if hits, _ = s.Search("йогурт капуста"); len(hits) != 0 {
		t.Fatalf("terms must all match: %+v", hits)
	}
	hits, _ = s.Search("go toolchain")
	if len(hits) != 1 || hits[0].Snippets[0].Text != "install GO toolchain" {
		t.Fatalf("case-insensitive, CR trimmed: %+v", hits)
	}
	if hits, _ = s.Search("   "); len(hits) != 0 {
		t.Fatal("empty query must return nothing")
	}
	if hits, _ = s.Search("SECRET_MARKER"); len(hits) != 0 {
		t.Fatal("excluded folder searched")
	}
}

func TestBacklinks(t *testing.T) {
	s := open(t, map[string]string{
		"A/Setup.md":           "target\n",
		"B/Setup.md":           "other target\n",
		"Notes/one.md":         "see [[Setup]] and [[A/Setup#Install|how to]]\n\n![[setup]]\n",
		"Notes/two.md":         "[[B/Setup]] [[Setup.md]] [[Setup2]] [[]]\n",
		"Notes/three.md":       "nothing [[Other]]\n",
		"Assistant/mbox/m.md":  "[[Setup]]\n",
		"Notes/pic.md":         "![[photo.jpg]]\n",
		"Notes/photo.jpg":      "x",
		"Notes/not-a-note.txt": "[[Setup]]\n",
	})
	got, err := s.Backlinks("A/Setup.md")
	if err != nil {
		t.Fatal(err)
	}
	var targets []string
	for _, b := range got {
		targets = append(targets, b.Path+"→"+b.Target)
	}
	want := []string{
		"Notes/one.md→Setup", "Notes/one.md→A/Setup", "Notes/one.md→setup",
		"Notes/two.md→B/Setup", "Notes/two.md→Setup.md",
	}
	if len(targets) != len(want) {
		t.Fatalf("got %v, want %v", targets, want)
	}
	for i := range want {
		if targets[i] != want[i] {
			t.Errorf("%d: got %q, want %q", i, targets[i], want[i])
		}
	}
	if got[2].Line != 3 {
		t.Errorf("line number: %+v", got[2])
	}
	got, _ = s.Backlinks("Notes/photo.jpg")
	if len(got) != 1 || got[0].Path != "Notes/pic.md" {
		t.Fatalf("attachment backlinks: %+v", got)
	}
}

func TestLinks(t *testing.T) {
	s := open(t, map[string]string{
		"a.md":                "[[B]] and [[B#h|alias]] and ![[Dir/C]] [[]]\n",
		"Dir/C.md":            "no links\n",
		"Assistant/logs/l.md": "[[Secret]]\n",
		"note.txt":            "[[B]]\n",
	})
	got, err := s.Links()
	if err != nil || len(got) != 1 || got[0].Path != "a.md" || len(got[0].Targets) != 2 || got[0].Targets[0] != "B" || got[0].Targets[1] != "Dir/C" {
		t.Fatalf("got %+v %v", got, err)
	}
}
