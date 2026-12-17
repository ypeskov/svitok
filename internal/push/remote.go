package push

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"golang.org/x/text/unicode/norm"
)

// Remote is the cloud side as the pusher sees it. Paths are relative to
// the vault root, in their on-disk spelling.
type Remote interface {
	// Check reports whether the remote's root folder exists and can be
	// listed. Called before the first upload.
	Check(ctx context.Context) error
	// Stat reports the state of one file: absent, present with an MD5, or
	// unknown (several entries under that name, a spelling that differs
	// only by Unicode normalization, no hash). Unknown is never equal to
	// anything, so nothing is uploaded over it.
	Stat(ctx context.Context, rel string) (RemoteState, error)
	Put(ctx context.Context, rel string, content []byte) error
	// Delete removes one file. On Google Drive rclone moves it to the trash.
	Delete(ctx context.Context, rel string) error
}

// RemoteState is what Stat found.
type RemoteState struct {
	Exists  bool
	MD5     string // lower-case hex; meaningful when Exists && !Unknown
	Unknown bool
}

// Rclone talks to the remote by running the rclone binary. It is the only
// place that knows rclone's command line.
//
// What is assumed about rclone here was taken from its documentation and
// has not been run against a real rclone or Google Drive on the development
// machine (see DEPLOY.md, step 7, "Things to verify"):
//   - `lsjson --files-only --hash --hash-type md5 <dir>` prints a JSON array
//     with "Name" and "Hashes":{"md5":...} and exits with code 3 when the
//     directory does not exist;
//   - `rcat <file>` replaces an existing file instead of adding a second
//     one with the same name;
//   - `deletefile <file>` moves the file to the trash on Google Drive.
type Rclone struct {
	Bin    string // binary; default "rclone"
	Config string // --config; empty: rclone's default
	Remote string // e.g. "vaultpush:" or "remote:Vault"
}

// exitDirNotFound is rclone's exit code for "directory not found".
const exitDirNotFound = 3

func (r *Rclone) target(rel string) string {
	if rel == "" {
		return r.Remote
	}
	if strings.HasSuffix(r.Remote, ":") || strings.HasSuffix(r.Remote, "/") {
		return r.Remote + rel
	}
	return r.Remote + "/" + rel
}

// run executes rclone with a fixed argument list (never a shell) and a
// minimal environment: nothing of this server's own configuration reaches
// the child process.
func (r *Rclone) run(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
	bin := r.Bin
	if bin == "" {
		bin = "rclone"
	}
	op := args[0]
	if r.Config != "" {
		args = append([]string{"--config", r.Config}, args...)
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}
	cmd.WaitDelay = 2 * time.Second
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		msg := strings.TrimSpace(errb.String())
		if len(msg) > 400 {
			msg = msg[len(msg)-400:]
		}
		return nil, &rcloneError{op: op, err: err, stderr: msg}
	}
	return out.Bytes(), nil
}

type rcloneError struct {
	op     string
	err    error
	stderr string
}

func (e *rcloneError) Error() string { return fmt.Sprintf("rclone %s: %v: %s", e.op, e.err, e.stderr) }
func (e *rcloneError) Unwrap() error { return e.err }

func (r *Rclone) Check(ctx context.Context) error {
	_, err := r.run(ctx, nil, "lsjson", "--files-only", "--hash", "--hash-type", "md5", r.target(""))
	return err
}

func (r *Rclone) Stat(ctx context.Context, rel string) (RemoteState, error) {
	dir, name := "", rel
	if i := strings.LastIndexByte(rel, '/'); i >= 0 {
		dir, name = rel[:i], rel[i+1:]
	}
	// The parent is listed, not the file itself: the answer "absent" then
	// rests on a successful listing, and duplicates become visible.
	out, err := r.run(ctx, nil, "lsjson", "--files-only", "--hash", "--hash-type", "md5", r.target(dir))
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() == exitDirNotFound {
			// "No such folder" is spelling-sensitive: a folder stored in
			// another Unicode normalization form (macOS writes й and ё
			// decomposed) is not found under this spelling, although the
			// periodic sync treats the two as one. Uploading would create
			// a twin folder, so such a path is never "absent".
			if norm.NFC.String(dir) != norm.NFD.String(dir) {
				return RemoteState{Exists: true, Unknown: true}, nil
			}
			return RemoteState{}, nil
		}
		return RemoteState{}, err
	}
	var items []struct {
		Name   string
		IsDir  bool
		Hashes map[string]string
	}
	if err := json.Unmarshal(out, &items); err != nil {
		return RemoteState{}, fmt.Errorf("rclone lsjson: unexpected output: %w", err)
	}
	want := norm.NFC.String(name)
	var st RemoteState
	for _, it := range items {
		if it.IsDir || norm.NFC.String(it.Name) != want {
			continue
		}
		md5 := strings.ToLower(it.Hashes["md5"])
		if st.Exists || it.Name != name || md5 == "" {
			st.Unknown = true
		}
		st.Exists, st.MD5 = true, md5
	}
	return st, nil
}

func (r *Rclone) Put(ctx context.Context, rel string, content []byte) error {
	if content == nil {
		content = []byte{}
	}
	_, err := r.run(ctx, content, "rcat", r.target(rel))
	return err
}

func (r *Rclone) Delete(ctx context.Context, rel string) error {
	_, err := r.run(ctx, nil, "deletefile", r.target(rel))
	return err
}
