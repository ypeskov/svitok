package search

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// The browser has its own copy of Search and Backlinks for the offline
// mode (web/src/offline/search.ts). testdata/vectors.json holds a small
// vault, queries, and the answers of this package; both this test and the
// frontend's search.test.ts check their implementation against it, so the
// two cannot drift apart unnoticed.
//
// After an intended change to the search rules, regenerate the answers:
//
//	UPDATE_VECTORS=1 go test ./internal/search -run TestVectors
//
// and make the frontend port follow.

type vecSnippet struct {
	Line int    `json:"line"`
	Text string `json:"text"`
}

type vecHit struct {
	Path      string       `json:"path"`
	NameMatch bool         `json:"nameMatch"`
	Count     int          `json:"count"`
	Snippets  []vecSnippet `json:"snippets"`
}

type vecLink struct {
	Path   string `json:"path"`
	Target string `json:"target"`
	Line   int    `json:"line"`
	Text   string `json:"text"`
}

type vectors struct {
	Files    map[string]string `json:"files"`
	Searches []struct {
		Query string   `json:"query"`
		Hits  []vecHit `json:"hits"`
	} `json:"searches"`
	Backlinks []struct {
		Path  string    `json:"path"`
		Links []vecLink `json:"links"`
	} `json:"backlinks"`
}

const vectorsFile = "testdata/vectors.json"

func TestVectors(t *testing.T) {
	raw, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	s := open(t, v.Files)
	update := os.Getenv("UPDATE_VECTORS") == "1"

	for i := range v.Searches {
		q := &v.Searches[i]
		hits, err := s.Search(q.Query)
		if err != nil {
			t.Fatal(err)
		}
		got := []vecHit{}
		for _, h := range hits {
			vh := vecHit{Path: h.Path, NameMatch: h.NameMatch, Count: h.Count, Snippets: []vecSnippet{}}
			for _, sn := range h.Snippets {
				vh.Snippets = append(vh.Snippets, vecSnippet{Line: sn.Line, Text: sn.Text})
			}
			got = append(got, vh)
		}
		if update {
			q.Hits = got
		} else if !reflect.DeepEqual(got, q.Hits) {
			t.Errorf("search %q:\n got %+v\nwant %+v", q.Query, got, q.Hits)
		}
	}
	for i := range v.Backlinks {
		b := &v.Backlinks[i]
		links, err := s.Backlinks(b.Path)
		if err != nil {
			t.Fatal(err)
		}
		got := []vecLink{}
		for _, l := range links {
			got = append(got, vecLink{Path: l.Path, Target: l.Target, Line: l.Line, Text: l.Text})
		}
		if update {
			b.Links = got
		} else if !reflect.DeepEqual(got, b.Links) {
			t.Errorf("backlinks of %q:\n got %+v\nwant %+v", b.Path, got, b.Links)
		}
	}
	if update {
		out, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(vectorsFile, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
