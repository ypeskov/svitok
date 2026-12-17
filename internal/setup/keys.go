package setup

import "unicode/utf8"

// KeyType is a key press the editor understands.
type KeyType int

const (
	KeyRune KeyType = iota
	KeyUp
	KeyDown
	KeyLeft
	KeyRight
	KeyHome
	KeyEnd
	KeyPgUp
	KeyPgDn
	KeyEnter
	KeyEsc
	KeyBackspace
	KeyDelete
	KeyCtrlC
	KeyCtrlS
	KeyCtrlU
)

// Key is one key press; Rune is set for KeyRune.
type Key struct {
	Type KeyType
	Rune rune
}

// decodeKeys turns bytes read from a terminal into key presses. rest is
// the tail that may be the beginning of a longer sequence: the caller puts
// it in front of the next read, or, if nothing follows, passes it again
// with final set.
func decodeKeys(buf []byte, final bool) (keys []Key, rest []byte) {
	for len(buf) > 0 {
		c := buf[0]
		switch {
		case c == 0x1b:
			if len(buf) == 1 {
				if !final {
					return keys, buf
				}
				keys = append(keys, Key{Type: KeyEsc})
				buf = buf[1:]
				continue
			}
			if buf[1] != '[' && buf[1] != 'O' {
				// Alt+key, or Esc typed just before another key.
				keys = append(keys, Key{Type: KeyEsc})
				buf = buf[1:]
				continue
			}
			end := 2
			for end < len(buf) && (buf[end] < 0x40 || buf[end] > 0x7e) {
				end++
			}
			if end == len(buf) {
				if !final {
					return keys, buf
				}
				return keys, nil // an unfinished sequence: drop it
			}
			if t, ok := escapeKey(string(buf[2 : end+1])); ok {
				keys = append(keys, Key{Type: t})
			}
			buf = buf[end+1:]
		case c == '\r' || c == '\n':
			keys = append(keys, Key{Type: KeyEnter})
			buf = buf[1:]
		case c == 0x7f || c == 0x08:
			keys = append(keys, Key{Type: KeyBackspace})
			buf = buf[1:]
		case c == 0x03:
			keys = append(keys, Key{Type: KeyCtrlC})
			buf = buf[1:]
		case c == 0x13:
			keys = append(keys, Key{Type: KeyCtrlS})
			buf = buf[1:]
		case c == 0x15:
			keys = append(keys, Key{Type: KeyCtrlU})
			buf = buf[1:]
		case c == 0x01:
			keys = append(keys, Key{Type: KeyHome})
			buf = buf[1:]
		case c == 0x05:
			keys = append(keys, Key{Type: KeyEnd})
			buf = buf[1:]
		case c < 0x20:
			buf = buf[1:]
		default:
			if !utf8.FullRune(buf) {
				if !final {
					return keys, buf
				}
				return keys, nil
			}
			r, n := utf8.DecodeRune(buf)
			if r != utf8.RuneError {
				keys = append(keys, Key{Type: KeyRune, Rune: r})
			}
			buf = buf[n:]
		}
	}
	return keys, nil
}

// escapeKey maps what follows "ESC [" or "ESC O" to a key.
func escapeKey(seq string) (KeyType, bool) {
	switch seq {
	case "A":
		return KeyUp, true
	case "B":
		return KeyDown, true
	case "C":
		return KeyRight, true
	case "D":
		return KeyLeft, true
	case "H", "1~", "7~":
		return KeyHome, true
	case "F", "4~", "8~":
		return KeyEnd, true
	case "3~":
		return KeyDelete, true
	case "5~":
		return KeyPgUp, true
	case "6~":
		return KeyPgDn, true
	}
	return 0, false
}
