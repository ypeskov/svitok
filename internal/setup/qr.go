package setup

import (
	"strings"

	"rsc.io/qr"
)

// qrQuiet is the blank margin around a QR code, in modules. The standard
// asks for four; on a terminal the margin is what separates the code from
// a background of the wrong colour, so it is not cut down.
const qrQuiet = 4

// QRLines draws text as a QR code for a terminal: two modules per
// character cell, one above the other, using half-block characters. The
// colours are set explicitly (white paper, black ink), so that the code
// can be scanned whatever the colours of the terminal are. It returns the
// lines and their width in cells.
func QRLines(text string) (lines []string, width int, err error) {
	code, err := qr.Encode(text, qr.L)
	if err != nil {
		return nil, 0, err
	}
	width = code.Size + 2*qrQuiet
	dark := func(x, y int) bool {
		x, y = x-qrQuiet, y-qrQuiet
		return x >= 0 && y >= 0 && x < code.Size && y < code.Size && code.Black(x, y)
	}
	for y := 0; y < width; y += 2 {
		var b strings.Builder
		b.WriteString("\x1b[97;40m") // bright white on black: a full block is paper
		for x := 0; x < width; x++ {
			switch top, bottom := dark(x, y), dark(x, y+1); {
			case top && bottom:
				b.WriteByte(' ')
			case top:
				b.WriteRune('▄')
			case bottom:
				b.WriteRune('▀')
			default:
				b.WriteRune('█')
			}
		}
		b.WriteString(sgrReset)
		lines = append(lines, b.String())
	}
	return lines, width, nil
}
