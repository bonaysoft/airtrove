package mediatags

import (
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func fixtureBytes(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func durationOf(t *testing.T, data []byte) *int64 {
	t.Helper()
	path := filepath.Join(t.TempDir(), "track.mp3")
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return Read(path).DurationMs
}

var (
	frame128 = mp3Frame(0x90, 417)
	frame64  = mp3Frame(0x50, 208)
)

func mp3Frame(bitrateByte byte, length int) []byte {
	f := make([]byte, length)
	copy(f, []byte{0xff, 0xfb, bitrateByte, 0x40})
	return f
}

func alternatingBitrateStream(header []byte, frames int) []byte {
	var b bytes.Buffer
	b.Write(header)
	for i := range frames {
		if i%3 == 0 {
			b.Write(frame128)
		} else {
			b.Write(frame64)
		}
	}
	return b.Bytes()
}

func ms(frames int) int64 { return int64(frames) * 1152 * 1000 / 44100 }

func xingFrame(magic string, frames uint32, streamBytes uint32) []byte {
	f := mp3Frame(0x90, 417)
	copy(f[36:], magic)
	binary.BigEndian.PutUint32(f[40:], 3)
	binary.BigEndian.PutUint32(f[44:], frames)
	binary.BigEndian.PutUint32(f[48:], streamBytes)
	return f
}

func vbriFrame(frames uint32, streamBytes uint32) []byte {
	f := mp3Frame(0x90, 417)
	copy(f[36:], "VBRI")
	binary.BigEndian.PutUint32(f[46:], streamBytes)
	binary.BigEndian.PutUint32(f[50:], frames)
	return f
}

// [spec: downloads/nodes/report-tags]
func TestReadsTheDurationOfAnMP3FromItsHeaderOrItsFrames(t *testing.T) {
	for _, fixture := range []string{"vbr.mp3", "vbr-noheader.mp3", "cbr-noheader.mp3"} {
		t.Run(fixture, func(t *testing.T) {
			got := durationOf(t, fixtureBytes(t, fixture))
			if got == nil || *got < 2500-200 || *got > 2500+200 {
				t.Fatalf("durationMs = %v, want 2500±200", got)
			}
		})
	}

	const frames = 300
	size := uint32(len(alternatingBitrateStream(xingFrame("Xing", 0, 0), frames)))
	for name, header := range map[string][]byte{
		"xing": xingFrame("Xing", frames, size),
		"info": xingFrame("Info", frames, size),
		"vbri": vbriFrame(frames, size),
		"none": frame128,
	} {
		t.Run(name, func(t *testing.T) {
			stream := alternatingBitrateStream(header, frames)
			want := ms(frames)
			if name == "none" {
				want = ms(frames + 1)
			}
			if got := durationOf(t, stream); got == nil || *got != want {
				t.Fatalf("durationMs = %v, want %d", got, want)
			}
			id3 := append([]byte{'I', 'D', '3', 4, 0, 0, 0, 0, 0, 20}, make([]byte, 20)...)
			tail := append([]byte("TAG"), make([]byte, 125)...)
			tagged := append(append(id3, stream...), tail...)
			if got := durationOf(t, tagged); got == nil || *got != want {
				t.Fatalf("with ID3 tags: durationMs = %v, want %d", got, want)
			}
		})
	}
}

type countingReader struct {
	io.ReadSeeker
	read int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.ReadSeeker.Read(p)
	c.read += n
	return n, err
}

// [spec: downloads/nodes/report-tags]
func TestTakesTheDurationFromTheHeaderWithoutReadingTheWholeFile(t *testing.T) {
	const frames = 20_000
	size := uint32(len(alternatingBitrateStream(xingFrame("Xing", 0, 0), frames)))
	r := &countingReader{ReadSeeker: bytes.NewReader(alternatingBitrateStream(xingFrame("Xing", frames, size), frames))}
	got, err := mp3Duration(r, 0)
	if err != nil || got != ms(frames) {
		t.Fatalf("duration = %d, %v; want %d", got, err, ms(frames))
	}
	if r.read > int(size)/10 {
		t.Fatalf("read %d of %d bytes", r.read, size)
	}
}

// [spec: downloads/nodes/report-tags]
func TestReportsNoDurationForACutOrDamagedMP3(t *testing.T) {
	const frames = 300
	size := uint32(len(alternatingBitrateStream(xingFrame("Xing", 0, 0), frames)))
	damaged := append(alternatingBitrateStream(frame128, frames/2), "not an mpeg frame"...)
	damaged = append(damaged, alternatingBitrateStream(frame128, frames/2)...)
	cases := map[string][]byte{
		"cut xing":          alternatingBitrateStream(xingFrame("Xing", frames, size), frames)[:size/2],
		"cut vbri":          alternatingBitrateStream(vbriFrame(frames, size), frames)[:size/2],
		"cut headerless":    alternatingBitrateStream(frame128, frames)[:size/2],
		"damaged":           damaged,
		"zero xing frames":  alternatingBitrateStream(xingFrame("Xing", 0, size), frames),
		"free format":       bytes.Repeat(mp3Frame(0x00, 417), frames),
		"lone sync":         {0xff, 0xfb, 0x90, 0x40, 0, 0, 0, 0, 0, 0, 0, 0},
		"ID3 past the end":  append([]byte{'I', 'D', '3', 4, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f}, frame128...),
		"ID3 then nothing":  append([]byte{'I', 'D', '3', 4, 0, 0, 0, 0, 0, 20}, make([]byte, 400)...),
		"ADTS AAC":          bytes.Repeat([]byte{0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0}, 40),
		"cut tagged.mp3":    fixtureBytes(t, "tagged.mp3")[:2000],
		"cut vbr.mp3":       fixtureBytes(t, "vbr.mp3")[:5000],
		"cut cbr-noheader":  fixtureBytes(t, "cbr-noheader.mp3")[:4000],
		"cut vbr-noheader":  fixtureBytes(t, "vbr-noheader.mp3")[:5001],
		"junk in vbr-nohdr": append(fixtureBytes(t, "vbr-noheader.mp3")[:3000], bytes.Repeat([]byte{0x55}, 5000)...),
	}
	for name, data := range cases {
		t.Run(name, func(t *testing.T) {
			if got := durationOf(t, data); got != nil {
				t.Fatalf("durationMs = %d, want none", *got)
			}
		})
	}
}
