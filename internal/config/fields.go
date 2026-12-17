package config

// Kind says how a setting is edited and shown.
type Kind int

const (
	Text     Kind = iota
	Path          // a file or directory; stored as an absolute path
	Duration      // a positive Go duration: 30s, 10m, 168h
	Bool          // "1" or absent
	Secret        // shown masked once set
	Password      // typed as a password, stored as its hash
)

// Field describes one setting: the variable that carries it and what a
// person needs to know to fill it in.
type Field struct {
	Key     string
	Group   string
	Label   string
	Kind    Kind
	Default string // used when the variable is absent or empty
	Help    string
}

// Fields lists every setting, in the order the settings editor shows them.
var Fields = []Field{
	{Key: "VAULT_ROOT", Group: "Vault", Label: "Vault folder", Kind: Path,
		Help: "The Obsidian vault to serve. Required."},
	{Key: "VAULT_SAFETY_DIR", Group: "Vault", Label: "Safety folder", Kind: Path,
		Help: "Where versions replaced by the web UI are kept. Required. Outside the vault, on the same filesystem."},
	{Key: "VAULT_STATE_DIR", Group: "Vault", Label: "State folder", Kind: Path,
		Help: "Where sessions are kept. Required unless only the development token is used. Outside the vault."},
	{Key: "VAULT_EXCLUDE", Group: "Vault", Label: "Hidden paths", Kind: Text,
		Help: "Comma-separated folders or files hidden from the UI and refused by the API. The list replaces the default one. Dot-names and *.tmp are always hidden."},
	{Key: "VAULT_READ_ONLY", Group: "Vault", Label: "Read-only", Kind: Bool,
		Help: "Serve the vault but refuse every change (for a trial run)."},
	{Key: "VAULT_RETENTION", Group: "Vault", Label: "Keep replaced versions", Kind: Duration, Default: "168h",
		Help: "How long the safety folder keeps a replaced version."},
	{Key: "VAULT_RESCAN", Group: "Vault", Label: "Full rescan every", Kind: Duration, Default: "30s",
		Help: "Period of the full rescan that catches changes the file watcher missed."},

	{Key: "LISTEN_ADDR", Group: "Server", Label: "Listen address", Kind: Text, Default: "127.0.0.1:3000",
		Help: "host:port. Must be a loopback address; a reverse proxy on the same machine publishes it."},
	{Key: "VAULT_PUBLIC_URL", Group: "Server", Label: "Public URL", Kind: Text,
		Help: "https://host the reverse proxy publishes the server under. Turns on Secure cookies, HSTS and the Host check."},

	{Key: "VAULT_PASSWORD_HASH", Group: "Sign-in", Label: "Password", Kind: Password,
		Help: "Password sign-in; needs the one-time code secret too. Only the hash of the password is stored."},
	{Key: "VAULT_TOTP_SECRET", Group: "Sign-in", Label: "One-time code secret", Kind: Secret,
		Help: "TOTP secret for the authenticator app. Press g to generate a new one."},
	{Key: "VAULT_GOOGLE_CLIENT_ID", Group: "Sign-in", Label: "Google client ID", Kind: Text,
		Help: "OAuth client of type \"Web application\". Redirect address: <Public URL>/auth/google/callback."},
	{Key: "VAULT_GOOGLE_CLIENT_SECRET", Group: "Sign-in", Label: "Google client secret", Kind: Secret,
		Help: "The secret of that OAuth client."},
	{Key: "VAULT_ALLOWED_EMAIL", Group: "Sign-in", Label: "Allowed Google e-mail", Kind: Text,
		Help: "The one Google account that may sign in."},
	{Key: "VAULT_DEV_TOKEN", Group: "Sign-in", Label: "Development token", Kind: Secret,
		Help: "Development only, at least 24 characters; refused together with a public URL. Press g to generate."},
	{Key: "VAULT_SESSION_IDLE", Group: "Sign-in", Label: "Session ends when idle for", Kind: Duration, Default: "168h",
		Help: "A session ends this long after its last use; every use moves the end. There is no limit counted from sign-in."},

	{Key: "VAULT_PUSH_REMOTE", Group: "Push to the cloud", Label: "rclone remote", Kind: Text,
		Help: "rclone remote that holds the vault in the cloud, e.g. vaultpush:. Empty: saved notes are not uploaded."},
	{Key: "VAULT_RCLONE", Group: "Push to the cloud", Label: "rclone binary", Kind: Text, Default: "rclone",
		Help: "The rclone program: a name looked up in PATH, or a full path."},
	{Key: "VAULT_RCLONE_CONFIG", Group: "Push to the cloud", Label: "rclone config file", Kind: Path,
		Help: "rclone's config file. Empty: rclone's own default."},
	{Key: "VAULT_PUSH_DELAY", Group: "Push to the cloud", Label: "Upload after quiet for", Kind: Duration, Default: "10s",
		Help: "Upload a note this long after its last save."},
	{Key: "VAULT_PUSH_MAX_DELAY", Group: "Push to the cloud", Label: "Upload at the latest after", Kind: Duration, Default: "60s",
		Help: "Upload at the latest this long after the first save not yet uploaded."},
}

var defaults = func() map[string]string {
	m := map[string]string{}
	for _, f := range Fields {
		m[f.Key] = f.Default
	}
	return m
}()

// Default returns the value a variable has when it is not set.
func Default(key string) string { return defaults[key] }
