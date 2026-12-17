#!/usr/bin/env python3
"""External writer for acceptance test 0.

Writes straight to the vault directory, with no knowledge of the web UI,
the way the other tools on the production server do:

  --how rename   write "<file>.tmp", fsync, os.replace()   (cron scripts)
  --how inplace  open(file, "wb") and write in two chunks  (Obsidian Sync)
  --how mixed    pick one of the two at random per operation

Payload:

  --payload append  read the file, append one unique token line, write back
  --payload fresh   overwrite the file with one unique token line

External writers serialise among themselves with flock() on lock files
outside the vault. The web UI knows nothing about these locks, so every race
between it and an external writer is still possible, while losses between
two external writers (which are not the web UI's business) are ruled out.

Every operation is appended to --log as one JSON line.
"""
import argparse
import fcntl
import hashlib
import json
import os
import random
import re
import time

LINE = re.compile(rb"^(?:[a-z]+[0-9]+-[0-9]+\n)*$")


def sha(b):
    return hashlib.sha256(b).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--vault", required=True)
    ap.add_argument("--files", required=True, help="comma-separated relative paths")
    ap.add_argument("--lockdir", required=True)
    ap.add_argument("--log", required=True)
    ap.add_argument("--id", required=True, help="writer id, letters then digits, e.g. ext0")
    ap.add_argument("--ops", type=int, required=True)
    ap.add_argument("--how", choices=["rename", "inplace", "mixed"], required=True)
    ap.add_argument("--payload", choices=["append", "fresh"], default="append")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--pause-ms", type=float, default=3.0)
    a = ap.parse_args()

    rnd = random.Random(a.seed)
    files = a.files.split(",")
    with open(a.log, "a", buffering=1) as log:
        for seq in range(a.ops):
            idx = rnd.randrange(len(files))
            path = os.path.join(a.vault, files[idx])
            how = a.how if a.how != "mixed" else rnd.choice(["rename", "inplace"])
            token = f"{a.id}-{seq}"
            with open(os.path.join(a.lockdir, f"{idx}.lock"), "w") as lk:
                fcntl.flock(lk, fcntl.LOCK_EX)
                t_read0 = time.time_ns()
                try:
                    with open(path, "rb") as f:
                        old = f.read()
                    read_hash = sha(old)
                except FileNotFoundError:
                    old, read_hash = b"", None
                t_read = time.time_ns()
                wellformed = bool(LINE.match(old))
                new = (old if a.payload == "append" else b"") + token.encode() + b"\n"

                # [t_c0, t_c1] brackets the instant the complete new content
                # became the file: the rename, or the last write in place.
                t_w0 = time.time_ns()
                if how == "rename":
                    tmp = path + ".tmp"
                    with open(tmp, "wb") as f:
                        f.write(new)
                        f.flush()
                        os.fsync(f.fileno())
                    t_c0 = time.time_ns()
                    os.replace(tmp, path)
                else:
                    with open(path, "wb") as f:  # truncates, then fills
                        half = len(new) // 2
                        f.write(new[:half])
                        f.flush()
                        time.sleep(rnd.random() * 0.002)
                        t_c0 = time.time_ns()
                        f.write(new[half:])
                t_c1 = t_w1 = time.time_ns()
            log.write(json.dumps({
                "writer": a.id, "seq": seq, "file": files[idx], "how": how, "tok": token,
                "read_hash": read_hash, "read_wellformed": wellformed, "write_hash": sha(new),
                "t_read0": t_read0, "t_read": t_read, "t_w0": t_w0, "t_c0": t_c0, "t_c1": t_c1, "t_w1": t_w1,
            }) + "\n")
            time.sleep(rnd.random() * a.pause_ms / 1000)


if __name__ == "__main__":
    main()
