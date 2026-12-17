#!/usr/bin/env python3
"""A stand-in for rclone in tests: the three commands vaultd runs, on a
local directory that plays the remote.

    fake_rclone.py [--config FILE] lsjson --files-only --hash --hash-type md5 DIR
    fake_rclone.py [--config FILE] rcat FILE          (content on standard input)
    fake_rclone.py [--config FILE] deletefile FILE

It imitates what rclone's documentation says about these commands (exit
code 3 for a missing directory, rcat replacing an existing file). It shows
what vaultd asks for; it proves nothing about the real rclone or about
Google Drive.

The optional config file is JSON and only steers the test:
    log      append one JSON line per call to this file
    trash    deletefile moves files here instead of unlinking them
    control  a directory; a file `fail-rcat` holding a number N makes the
             next N rcat calls fail, `delay-rcat` holding seconds makes
             rcat wait that long after reading its input
"""
import hashlib
import json
import os
import sys
import time


def main() -> int:
    args = sys.argv[1:]
    cfg = {}
    if len(args) >= 2 and args[0] == "--config":
        with open(args[1]) as f:
            cfg = json.load(f)
        args = args[2:]
    if not args:
        return 2
    op, target = args[0], args[-1]
    data = sys.stdin.buffer.read() if op == "rcat" else None

    def log(result):
        if cfg.get("log"):
            rec = {"op": op, "args": args, "target": target, "result": result,
                   "env": sorted(os.environ)}
            if data is not None:
                rec["md5"] = hashlib.md5(data).hexdigest()
                rec["size"] = len(data)
            with open(cfg["log"], "a") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    def control(name):
        path = os.path.join(cfg.get("control", ""), name)
        try:
            with open(path) as f:
                return path, f.read().strip()
        except OSError:
            return path, ""

    if op == "lsjson":
        if args[1:-1] != ["--files-only", "--hash", "--hash-type", "md5"]:
            log("bad arguments")
            return 2
        if not os.path.isdir(target):
            log("directory not found")
            print("directory not found", file=sys.stderr)
            return 3
        items = []
        for name in sorted(os.listdir(target)):
            full = os.path.join(target, name)
            if os.path.isfile(full):
                with open(full, "rb") as f:
                    body = f.read()
                items.append({"Path": name, "Name": name, "Size": len(body), "IsDir": False,
                              "Hashes": {"md5": hashlib.md5(body).hexdigest()}})
        print(json.dumps(items, ensure_ascii=False))
        log("ok")
        return 0

    if op == "rcat":
        path, n = control("fail-rcat")
        if n.isdigit() and int(n) > 0:
            with open(path, "w") as f:
                f.write(str(int(n) - 1))
            log("failed on request")
            print("simulated failure", file=sys.stderr)
            return 1
        _, delay = control("delay-rcat")
        if delay:
            time.sleep(float(delay))
        os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
        tmp = target + ".fake-partial"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, target)
        log("ok")
        return 0

    if op == "deletefile":
        if not os.path.isfile(target):
            log("file not found")
            return 4
        if cfg.get("trash"):
            os.makedirs(cfg["trash"], exist_ok=True)
            os.replace(target, os.path.join(cfg["trash"], "%d-%s" % (time.time_ns(), os.path.basename(target))))
        else:
            os.unlink(target)
        log("ok")
        return 0

    log("unknown command")
    return 2


if __name__ == "__main__":
    sys.exit(main())
