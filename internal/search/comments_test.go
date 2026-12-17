package search

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// testdata/comments.json is shared with web/src/lib/obsidian/comments.test.ts: the
// reading view hides exactly the comments that backlinks skip.
func TestComments(t *testing.T) {
	raw, err := os.ReadFile("testdata/comments.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name     string   `json:"name"`
		Text     string   `json:"text"`
		Comments []string `json:"comments"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range cases {
		got := []string{}
		for _, s := range comments(c.Text) {
			got = append(got, c.Text[s.from:s.to])
		}
		if !reflect.DeepEqual(got, c.Comments) {
			t.Errorf("%s: %q\n got %q\nwant %q", c.Name, c.Text, got, c.Comments)
		}
	}
}

func TestInSpans(t *testing.T) {
	s := []span{{2, 4}, {8, 9}}
	for pos, want := range map[int]bool{1: false, 2: true, 3: true, 4: false, 7: false, 8: true, 9: false} {
		if inSpans(s, pos) != want {
			t.Errorf("inSpans(%d) = %v", pos, !want)
		}
	}
}
