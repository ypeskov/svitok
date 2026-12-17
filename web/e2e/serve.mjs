// Starts the real server binary on a freshly generated fixture vault.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// `node serve.mjs` runs the development configuration (token sign-in);
// `node serve.mjs password` runs password + TOTP sign-in on the next port;
// `node serve.mjs push` runs the development configuration with push on
// write enabled, on the port after that.
const withPassword = process.argv[2] === 'password'
const withPush = process.argv[2] === 'push'
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dir = (process.env.E2E_DIR ?? path.join(os.homedir(), '.cache', 'svitok-e2e')) + (withPassword ? '-password' : withPush ? '-push' : '')
const port = String(Number(process.env.E2E_PORT ?? 3210) + (withPassword ? 1 : withPush ? 2 : 0))
const bin = path.join(repo, 'bin', 'vaultd')
if (!fs.existsSync(bin)) {
  console.error('bin/vaultd is missing: run `make build` first')
  process.exit(1)
}
// The directory is wiped on every run, so only ever wipe one this script
// created itself (it leaves a marker file there).
const marker = path.join(dir, '.svitok-e2e')
if (fs.existsSync(dir)) {
  if (!fs.existsSync(marker)) {
    console.error(`${dir} exists and was not created by this script; refusing to delete it`)
    process.exit(1)
  }
  fs.rmSync(dir, { recursive: true, force: true })
}
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(marker, '')
execFileSync('python3', [path.join(repo, 'tools', 'make_fixture.py'), path.join(dir, 'vault')], { stdio: 'ignore' })

const env = {
  ...process.env,
  VAULT_ROOT: path.join(dir, 'vault'),
  VAULT_SAFETY_DIR: path.join(dir, 'safety'),
  LISTEN_ADDR: `127.0.0.1:${port}`,
  VAULT_RESCAN: '5s',
  // The fixture's two hidden folders; the default list has the dot-folders only.
  VAULT_EXCLUDE: 'Assistant/logs, Assistant/mbox, .obsidian, .trash',
}
if (withPush) {
  // Push on write, against a stand-in for rclone and a directory that plays
  // the cloud. The other two servers run without it: the feature is off
  // unless configured.
  const remote = path.join(dir, 'remote')
  fs.cpSync(path.join(dir, 'vault'), remote, { recursive: true }) // both sides start in sync
  fs.mkdirSync(path.join(dir, 'rclone-control'))
  const conf = path.join(dir, 'rclone-fake.json')
  fs.writeFileSync(conf, JSON.stringify({ log: path.join(dir, 'rclone-calls.log'), control: path.join(dir, 'rclone-control'), trash: path.join(dir, 'remote-trash') }))
  env.VAULT_PUSH_REMOTE = remote
  env.VAULT_RCLONE = path.join(repo, 'tools', 'fake_rclone.py')
  env.VAULT_RCLONE_CONFIG = conf
  env.VAULT_PUSH_DELAY = '1500ms'
}
if (withPassword) {
  // Test credentials; they protect nothing but the generated fixture.
  env.VAULT_PASSWORD_HASH = execFileSync(bin, ['hash-password'], { input: 'e2e test password\n', stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim()
  env.VAULT_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
  env.VAULT_STATE_DIR = path.join(dir, 'state')
} else {
  env.VAULT_DEV_TOKEN = 'e2e-token-0123456789abcdef-e2e'
}
const child = spawn(bin, [], { stdio: 'inherit', env })
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
child.on('exit', (code) => process.exit(code ?? 0))
