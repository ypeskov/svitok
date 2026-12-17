package auth

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A session lives a week from its last use, however long ago the sign-in was.
func TestSessionSlides(t *testing.T) {
	m, _, now := passwordManager(t, t.TempDir())
	id, _ := m.NewSession("password", "")
	start := *now
	for now.Sub(start) < 60*24*time.Hour {
		*now = now.Add(6 * 24 * time.Hour)
		if !m.Valid(id) {
			t.Fatalf("a session used every 6 days ended after %v", now.Sub(start))
		}
	}

	// Unused for a week and a minute: over.
	quiet, _ := m.NewSession("password", "")
	*now = now.Add(7*24*time.Hour + time.Minute)
	if m.Valid(quiet) {
		t.Fatal("a session unused for 7 days and a minute is still accepted")
	}
	if m.Count() != 0 {
		t.Fatalf("count %d", m.Count())
	}
}

// Requests within the hour do not each write the state file; the first
// one after it does, and says so (the cookie is then sent again).
func TestSessionExtensionIsThrottled(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	id, _ := m.NewSession("password", "")
	saves := m.saves
	for range 100 {
		*now = now.Add(30 * time.Second)
		if ok, extended := m.Use(id, "198.51.100.7"); !ok || extended {
			t.Fatalf("ok %v, extended %v within the hour", ok, extended)
		}
	}
	if m.saves != saves {
		t.Fatalf("%d state writes for requests within the hour", m.saves-saves)
	}
	if m.Count() != 1 || m.saves != saves {
		t.Fatal("counting sessions wrote the state")
	}
	*now = now.Add(11 * time.Minute) // 61 minutes after sign-in
	if ok, extended := m.Use(id, "198.51.100.7"); !ok || !extended {
		t.Fatalf("ok %v, extended %v after the hour", ok, extended)
	}
	if m.saves != saves+1 {
		t.Fatalf("%d state writes for the extension", m.saves-saves)
	}
	if ok, extended := m.Use(id, ""); !ok || extended {
		t.Fatal("extended twice in a row")
	}

	// The extension is on disk: a restart counts the week from it.
	m2, err := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	m2.now = m.now
	*now = now.Add(7*24*time.Hour - time.Minute)
	if !m2.Valid(id) {
		t.Fatal("the extension was lost on restart")
	}
	list, err := ListSessions(dir, 0, *now)
	if err != nil || len(list) != 1 || list[0].LastClient != "198.51.100.7" {
		t.Fatalf("list: %+v, %v", list, err)
	}
}

// The Use of a 1-minute session (development) is not throttled for an hour.
func TestShortSessionsThrottleLess(t *testing.T) {
	m, err := New(Options{DevToken: strings.Repeat("x", 24), Idle: 24 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	m.now = func() time.Time { return now }
	id, _ := m.NewSession("dev", "")
	now = now.Add(2 * time.Minute)
	if _, extended := m.Use(id, ""); !extended {
		t.Fatal("not extended after a tenth of its life")
	}
}

// `vaultd sessions revoke-all` ends every session of a running server,
// one in use at that moment included, without a restart; signing in again
// works, and the end survives a restart.
func TestRevokeAllFromOutside(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	a, _ := m.NewClientSession("password", "Phone", "203.0.113.5")
	*now = now.Add(time.Minute)
	b, _ := m.NewSession("google", "Laptop")
	if !m.Valid(a) || !m.Valid(b) {
		t.Fatal("setup")
	}
	list, err := ListSessions(dir, 0, *now)
	if err != nil || len(list) != 2 || list[0].Agent != "Phone" || list[0].Client != "203.0.113.5" || list[1].Method != "google" {
		t.Fatalf("list: %+v, %v", list, err)
	}

	*now = now.Add(time.Minute)
	n, err := RevokeAll(dir, 0, *now)
	if err != nil || n != 2 {
		t.Fatalf("revoke-all: %d, %v", n, err)
	}
	if m.Alive(a) || m.Valid(a) || m.Valid(b) || m.Count() != 0 {
		t.Fatal("a session outlived revoke-all")
	}
	if list, _ := ListSessions(dir, 0, *now); len(list) != 0 {
		t.Fatalf("listed after revoke-all: %+v", list)
	}
	c, _ := m.NewSession("password", "")
	if !m.Valid(c) {
		t.Fatal("a sign-in after revoke-all is refused")
	}
	m2, err := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	m2.now = m.now
	if m2.Valid(a) || m2.Valid(b) || !m2.Valid(c) {
		t.Fatal("after a restart")
	}

	// Run a second time, later: the newer session goes too.
	*now = now.Add(time.Minute)
	if n, err := RevokeAll(dir, 0, *now); err != nil || n != 1 {
		t.Fatalf("second revoke-all: %d, %v", n, err)
	}
	if m.Valid(c) || m2.Valid(c) {
		t.Fatal("second revoke-all")
	}
}

// Run as root on the service user's state directory, revoke-all gives the
// file it writes to that user, private, so the server can read it.
func TestRevokeAllAsRootKeepsTheFileTheServices(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	id, _ := m.NewSession("password", "")
	var dirStat syscall.Stat_t
	if err := syscall.Stat(dir, &dirStat); err != nil {
		t.Fatal(err)
	}
	type call struct {
		path     string
		uid, gid int
	}
	var calls []call
	geteuid = func() int { return int(dirStat.Uid) + 1 } // somebody else: root under sudo
	record := func(fd, uid, gid int) error {
		p, _ := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", fd))
		calls = append(calls, call{p, uid, gid})
		return nil
	}
	fchown = record
	t.Cleanup(func() { geteuid, fchown = os.Geteuid, unix.Fchown })

	if _, err := RevokeAll(dir, 0, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || calls[0].uid != int(dirStat.Uid) || calls[0].gid != int(dirStat.Gid) ||
		filepath.Dir(calls[0].path) != dir {
		t.Fatalf("chown calls: %+v, directory owner %d:%d", calls, dirStat.Uid, dirStat.Gid)
	}
	st, err := os.Stat(filepath.Join(dir, revokedFile))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("revocation file: %v, %v", st, err)
	}
	if _, err := os.Stat(filepath.Join(dir, revokedFile+".tmp")); !os.IsNotExist(err) {
		t.Fatal("temporary file left behind")
	}
	*now = now.Add(2 * time.Second)
	if m.Valid(id) {
		t.Fatal("the server did not honour the file")
	}

	// A chown that fails leaves no file the server could not use.
	fchown = func(int, int, int) error { return os.ErrPermission }
	if _, err := RevokeAll(dir, 0, now.Add(time.Second)); err == nil {
		t.Fatal("a failed chown is not reported")
	}
	if _, err := os.Stat(filepath.Join(dir, revokedFile+".tmp")); !os.IsNotExist(err) {
		t.Fatal("temporary file left behind after a failed chown")
	}

	// As the owner of the directory, nothing is given away.
	calls = nil
	geteuid, fchown = func() int { return int(dirStat.Uid) }, record
	if _, err := RevokeAll(dir, 0, now.Add(time.Second)); err != nil || len(calls) != 0 {
		t.Fatalf("as the owner: %v, %+v", err, calls)
	}
}

// A revocation file the server cannot make sense of ends every session
// rather than none; new sign-ins still work.
func TestUnreadableRevocationEndsSessions(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	id, _ := m.NewSession("password", "")
	*now = now.Add(time.Second)
	if err := os.WriteFile(filepath.Join(dir, revokedFile), []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	os.Chtimes(filepath.Join(dir, revokedFile), *now, *now) // written now, on the test's clock
	if m.Valid(id) {
		t.Fatal("a session outlived a revocation file that cannot be read")
	}
	*now = now.Add(time.Second)
	id2, _ := m.NewSession("password", "")
	if !m.Valid(id2) {
		t.Fatal("no sign-in possible after an unreadable revocation file")
	}
}

// A state folder that does not exist, or a relative one (which the server
// resolves elsewhere), is an error, not "ended 0 sessions"; no directory
// is created.
func TestRevokeAllWithoutStateDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if _, err := RevokeAll(dir, 0, time.Now()); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("missing folder: %v", err)
	}
	if _, err := RevokeAll("state", 0, time.Now()); err == nil || !strings.Contains(err.Error(), "absolute") {
		t.Fatalf("relative folder: %v", err)
	}
	if list, err := ListSessions(dir, 0, time.Now()); err != nil || len(list) != 0 {
		t.Fatalf("listing a missing folder: %v, %v", list, err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("revoke-all created the state directory")
	}
}

// A new password or TOTP secret, or another allowed Google account, ends
// every session at the next start; the same credentials keep them.
func TestCredentialChangeEndsSessions(t *testing.T) {
	dir := t.TempDir()
	m, _, _ := passwordManager(t, dir)
	opt := Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, AllowedEmail: "a@example.org", StateDir: dir}
	restart := func(o Options) *Manager {
		t.Helper()
		m2, err := New(o)
		if err != nil {
			t.Fatal(err)
		}
		m2.now = m.now
		return m2
	}
	m = restart(opt)
	id, _ := m.NewSession("password", "")
	if m = restart(opt); !m.Valid(id) {
		t.Fatal("same credentials: session lost")
	}

	newHash, _ := HashPassword("another password entirely")
	newSecret, _ := NewTOTPSecret()
	for name, change := range map[string]func(o *Options){
		"password":      func(o *Options) { o.PasswordHash = newHash },
		"TOTP secret":   func(o *Options) { o.TOTPSecret = newSecret },
		"allowed email": func(o *Options) { o.AllowedEmail = "b@example.org" },
	} {
		m = restart(opt)
		id, _ := m.NewSession("password", "")
		next := opt
		change(&next)
		if m = restart(next); m.Valid(id) || m.Count() != 0 {
			t.Errorf("%s changed: the session lives on", name)
		}
		if m = restart(opt); m.Valid(id) {
			t.Errorf("%s changed back: the session came back", name)
		}
	}
}

// A state file from before fingerprints were kept: its sessions are kept.
func TestStateWithoutFingerprintIsAdopted(t *testing.T) {
	dir := t.TempDir()
	m, _, _ := passwordManager(t, dir)
	id, _ := m.NewSession("password", "")
	path := filepath.Join(dir, sessionsFile)
	data, _ := os.ReadFile(path)
	old := strings.Replace(string(data), `"creds":"`+m.st.Creds+`"`, `"x":""`, 1)
	if old == string(data) {
		t.Fatal("no fingerprint in the state file")
	}
	os.WriteFile(path, []byte(old), 0o600)
	m2, err := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	m2.now = m.now
	if !m2.Valid(id) {
		t.Fatal("upgrade ended the session")
	}
}

// Root must not be led by links the service user can plant: a link under
// the temporary name is replaced, not written through, and a state folder
// reached through a link is refused.
func TestRevokeAllFollowsNoLinks(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "state")
	os.Mkdir(state, 0o700)
	victim := filepath.Join(dir, "victim")
	os.WriteFile(victim, []byte("precious"), 0o644)
	os.Symlink(victim, filepath.Join(state, revokedFile+".tmp"))
	if _, err := RevokeAll(state, 0, time.Now()); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(victim); string(data) != "precious" {
		t.Fatalf("written through a link: %q", data)
	}
	if st, err := os.Lstat(filepath.Join(state, revokedFile)); err != nil || !st.Mode().IsRegular() {
		t.Fatalf("revocation file: %v, %v", st, err)
	}

	// The final name a link: replaced as an entry, the target untouched.
	os.Remove(filepath.Join(state, revokedFile))
	os.Symlink(victim, filepath.Join(state, revokedFile))
	if _, err := RevokeAll(state, 0, time.Now()); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(victim); string(data) != "precious" {
		t.Fatalf("written through a link: %q", data)
	}

	// A folder on the way swapped for a link.
	link := filepath.Join(dir, "link")
	os.Symlink(state, link)
	if _, err := RevokeAll(link, 0, time.Now()); err == nil || !strings.Contains(err.Error(), "symbolic link") {
		t.Fatalf("through a link: %v", err)
	}
	if _, err := ListSessions(link, 0, time.Now()); err == nil {
		t.Fatal("listed through a link")
	}
}

// A damaged revocation or state file does not stop revoke-all, and a
// damaged revocation file ends the same sessions after every restart,
// not every session each time.
func TestDamagedFilesDoNotBlockRevocation(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	old, _ := m.NewSession("password", "")
	os.WriteFile(filepath.Join(dir, revokedFile), nil, 0o600) // a crash right after a write
	stamp := now.Add(-time.Hour)
	os.Chtimes(filepath.Join(dir, revokedFile), stamp, stamp)
	os.WriteFile(filepath.Join(dir, sessionsFile), []byte("{broken"), 0o600)
	n, err := RevokeAll(dir, 0, now.Add(time.Second))
	if err != nil || n != -1 {
		t.Fatalf("revoke-all on damaged files: %d, %v", n, err)
	}
	*now = now.Add(2 * time.Second)
	if m.Valid(old) {
		t.Fatal("session lives on")
	}

	// Damaged file, mtime in the past: sessions made after it survive restarts.
	dir2 := t.TempDir()
	m2, _, now2 := passwordManager(t, dir2)
	os.WriteFile(filepath.Join(dir2, revokedFile), []byte("garbage"), 0o600)
	past := now2.Add(-time.Minute)
	os.Chtimes(filepath.Join(dir2, revokedFile), past, past)
	id, _ := m2.NewSession("password", "")
	for range 2 {
		m3, err := New(Options{PasswordHash: m2.opt.PasswordHash, TOTPSecret: m2.opt.TOTPSecret, StateDir: dir2})
		if err != nil {
			t.Fatal(err)
		}
		m3.now = m2.now
		if !m3.Valid(id) {
			t.Fatal("a restart with a damaged revocation file ended a later session")
		}
	}
}

// A revocation file that cannot even be checked ends the sessions there
// are, once; signing in afterwards works.
func TestRevocationStatErrorEndsSessionsOnce(t *testing.T) {
	dir := t.TempDir()
	m, _, now := passwordManager(t, dir)
	old, _ := m.NewSession("password", "")
	os.Symlink(revokedFile, filepath.Join(dir, revokedFile)) // a loop: stat fails
	*now = now.Add(time.Second)
	if m.Valid(old) {
		t.Fatal("session outlived a revocation file that cannot be checked")
	}
	*now = now.Add(time.Second)
	id, _ := m.NewSession("password", "")
	*now = now.Add(time.Second)
	if !m.Valid(id) || !m.Valid(id) {
		t.Fatal("no sign-in possible while the revocation file cannot be checked")
	}
}

// "Sign out everywhere" whose state write failed is written again at the
// next use, so the sessions do not come back at a restart.
func TestFailedSaveIsRetried(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes anywhere")
	}
	dir := t.TempDir()
	m, _, _ := passwordManager(t, dir)
	a, _ := m.NewSession("password", "")
	os.Chmod(dir, 0o500)
	t.Cleanup(func() { os.Chmod(dir, 0o700) })
	m.LogoutAll()
	if !m.unsaved {
		t.Fatal("a failed write went unnoticed")
	}
	os.Chmod(dir, 0o700)
	b, _ := m.NewSession("password", "")
	m.Logout(b)
	m.Valid("anything")
	m2, err := New(Options{PasswordHash: m.opt.PasswordHash, TOTPSecret: m.opt.TOTPSecret, StateDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	m2.now = m.now
	if m.unsaved || m2.Valid(a) {
		t.Fatal("a session ended everywhere came back after a restart")
	}
}
