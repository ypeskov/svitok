// One-time codes for the password server, as an authenticator app would
// show them, handed out without waiting where the server allows it.
//
// The server accepts a code of the current 30-second step or of the one
// before or after it (clock drift), and only for a step later than the
// last one it accepted (a code is used once). So up to three sign-ins can
// go through at once; only after that does a new code need a new step.
//
// The last step handed out is kept in a file next to the password
// server's state, so every spec file of this worker's slot sees the same
// value, and a restarted worker does too. The file is wiped together with
// the server's state when serve.mjs starts the server.
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DIR, TOTP_SECRET } from './env'

const PERIOD = 30_000
/** A code of the step before the current one is refused from the next
 *  step boundary on; it is handed out only with this much time left. */
const MARGIN = 5_000
const LAST = path.join(DIR + '-password', 'e2e-totp-last-step')

function base32Decode(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of s) bits += alphabet.indexOf(c).toString(2).padStart(5, '0')
  return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
}

/** The code an authenticator app shows for a given 30-second step. */
export function totp(step: number): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', base32Decode(TOTP_SECRET)).update(msg).digest()
  const off = mac[mac.length - 1]! & 0x0f
  return String((mac.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

export const currentStep = () => Math.floor(Date.now() / PERIOD)

function lastHandedOut(): number {
  try {
    return Number(fs.readFileSync(LAST, 'utf8')) || 0
  } catch {
    return 0 // a fresh server: it has accepted no code yet
  }
}

/** A code for a step the server has not accepted yet and will accept now.
 *  Use it right away: the step is recorded as used as soon as it is handed out. */
export async function freshCode(): Promise<string> {
  const last = lastHandedOut()
  for (;;) {
    const now = Date.now()
    const cur = Math.floor(now / PERIOD)
    const left = (cur + 1) * PERIOD - now
    const step = Math.max(last + 1, left > MARGIN ? cur - 1 : cur)
    if (step <= cur + 1) {
      fs.writeFileSync(LAST, String(step))
      return totp(step)
    }
    // Every step the server would accept now is used: wait until `step`
    // is the next one.
    await new Promise((r) => setTimeout(r, (step - 1) * PERIOD - now + 50))
  }
}
