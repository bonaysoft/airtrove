package mediatags

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
)

const maxPaddingAfterID3 = 64 << 10

type mpegFrame struct {
	version    int
	layer      int
	sampleRate int
	samples    int
	length     int
	mono       bool
}

var mpegBitrates = map[[2]int][16]int{
	{1, 1}: {0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448},
	{1, 2}: {0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384},
	{1, 3}: {0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320},
	{2, 1}: {0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256},
	{2, 2}: {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160},
	{2, 3}: {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160},
}

const mpeg25 = 25

var mpegVersions = [4]int{mpeg25, 0, 2, 1}

var mpegSampleRates = map[int][3]int{
	1:      {44100, 48000, 32000},
	2:      {22050, 24000, 16000},
	mpeg25: {11025, 12000, 8000},
}

func parseMPEGFrame(h []byte) (mpegFrame, bool) {
	if len(h) < 4 || h[0] != 0xff || h[1]&0xe0 != 0xe0 {
		return mpegFrame{}, false
	}
	version := mpegVersions[h[1]>>3&3]
	layer := 4 - int(h[1]>>1&3)
	bitrateIndex, rateIndex := int(h[2]>>4), int(h[2]>>2&3)
	if version == 0 || layer == 4 || bitrateIndex == 0 || bitrateIndex == 15 || rateIndex == 3 {
		return mpegFrame{}, false
	}
	table := version
	if table == mpeg25 {
		table = 2
	}
	bitrate := mpegBitrates[[2]int{table, layer}][bitrateIndex] * 1000
	f := mpegFrame{
		version:    version,
		layer:      layer,
		sampleRate: mpegSampleRates[version][rateIndex],
		mono:       h[3]>>6 == 3,
	}
	padding := int(h[2] >> 1 & 1)
	switch {
	case layer == 1:
		f.samples = 384
		f.length = (12*bitrate/f.sampleRate + padding) * 4
	case layer == 3 && version != 1:
		f.samples = 576
		f.length = 72*bitrate/f.sampleRate + padding
	default:
		f.samples = 1152
		f.length = 144*bitrate/f.sampleRate + padding
	}
	return f, f.length > 4
}

func (f mpegFrame) sameStream(o mpegFrame) bool {
	return f.version == o.version && f.layer == o.layer && f.sampleRate == o.sampleRate && f.mono == o.mono
}

func mp3Duration(r io.ReadSeeker, start int64) (int64, error) {
	end, err := mp3AudioEnd(r)
	if err != nil {
		return 0, err
	}
	pos, first, err := firstMPEGFrame(r, start, end)
	if err != nil {
		return 0, err
	}
	frames, found, err := vbrHeaderFrames(r, pos, end, first)
	if err != nil {
		return 0, err
	}
	if !found {
		return countMPEGFrames(r, pos, end, first)
	}
	if frames == 0 {
		return 0, errNoDuration
	}
	return int64(frames) * int64(first.samples) * 1000 / int64(first.sampleRate), nil
}

func mp3AudioEnd(r io.ReadSeeker) (int64, error) {
	end, err := r.Seek(0, io.SeekEnd)
	if err != nil {
		return 0, err
	}
	if end >= 128 && tagAt(r, end-128, "TAG") {
		end -= 128
	}
	if end < 32 || !tagAt(r, end-32, "APETAGEX") {
		return end, nil
	}
	footer := make([]byte, 32)
	if _, err := r.Seek(end-32, io.SeekStart); err != nil {
		return 0, err
	}
	if _, err := io.ReadFull(r, footer); err != nil {
		return 0, err
	}
	size := int64(binary.LittleEndian.Uint32(footer[12:16]))
	if binary.LittleEndian.Uint32(footer[20:24])&(1<<31) != 0 {
		size += 32
	}
	if size > end {
		return 0, errNoDuration
	}
	return end - size, nil
}

func tagAt(r io.ReadSeeker, at int64, magic string) bool {
	got := make([]byte, len(magic))
	if _, err := r.Seek(at, io.SeekStart); err != nil {
		return false
	}
	_, err := io.ReadFull(r, got)
	return err == nil && string(got) == magic
}

func firstMPEGFrame(r io.ReadSeeker, start, end int64) (int64, mpegFrame, error) {
	if start >= end {
		return 0, mpegFrame{}, errNoDuration
	}
	if _, err := r.Seek(start, io.SeekStart); err != nil {
		return 0, mpegFrame{}, err
	}
	window := make([]byte, min(end-start, maxPaddingAfterID3))
	n, err := io.ReadFull(r, window)
	if err != nil && err != io.ErrUnexpectedEOF {
		return 0, mpegFrame{}, errNoDuration
	}
	window = window[:n]
	head := make([]byte, 4)
	for i := range window {
		f, ok := parseMPEGFrame(window[i:])
		if !ok {
			continue
		}
		next := start + int64(i) + int64(f.length)
		if next == end {
			return start + int64(i), f, nil
		}
		if next+4 > end {
			continue
		}
		if _, err := r.Seek(next, io.SeekStart); err != nil {
			return 0, mpegFrame{}, err
		}
		if _, err := io.ReadFull(r, head); err != nil {
			continue
		}
		if g, ok := parseMPEGFrame(head); ok && g.sameStream(f) {
			return start + int64(i), f, nil
		}
	}
	return 0, mpegFrame{}, errNoDuration
}

func vbrHeaderFrames(r io.ReadSeeker, pos, end int64, f mpegFrame) (frames uint32, found bool, err error) {
	if f.layer != 3 {
		return 0, false, nil
	}
	if _, err := r.Seek(pos, io.SeekStart); err != nil {
		return 0, false, err
	}
	frame := make([]byte, min(int64(f.length), end-pos))
	if _, err := io.ReadFull(r, frame); err != nil {
		return 0, false, err
	}
	sideInfo := 17
	switch {
	case f.version == 1 && !f.mono:
		sideInfo = 32
	case f.version != 1 && f.mono:
		sideInfo = 9
	}
	streamBytes := end - pos
	if xing := frame[min(4+sideInfo, len(frame)):]; len(xing) >= 8 && (bytes.HasPrefix(xing, []byte("Xing")) || bytes.HasPrefix(xing, []byte("Info"))) {
		flags := binary.BigEndian.Uint32(xing[4:8])
		if flags&1 == 0 || len(xing) < 12 {
			return 0, false, nil
		}
		frames = binary.BigEndian.Uint32(xing[8:12])
		if flags&2 != 0 && (len(xing) < 16 || !streamHoldsDeclaredBytes(binary.BigEndian.Uint32(xing[12:16]), streamBytes)) {
			return 0, false, errNoDuration
		}
		return frames, true, nil
	}
	if vbri := frame[min(36, len(frame)):]; len(vbri) >= 18 && bytes.HasPrefix(vbri, []byte("VBRI")) {
		if !streamHoldsDeclaredBytes(binary.BigEndian.Uint32(vbri[10:14]), streamBytes) {
			return 0, false, errNoDuration
		}
		return binary.BigEndian.Uint32(vbri[14:18]), true, nil
	}
	return 0, false, nil
}

func streamHoldsDeclaredBytes(declared uint32, actual int64) bool {
	diff := actual - int64(declared)
	return max(diff, -diff) <= int64(declared)/50
}

func countMPEGFrames(r io.ReadSeeker, pos, end int64, first mpegFrame) (int64, error) {
	if _, err := r.Seek(pos, io.SeekStart); err != nil {
		return 0, err
	}
	br := bufio.NewReaderSize(r, 64<<10)
	var samples int64
	for pos < end {
		head, err := br.Peek(4)
		if err != nil {
			return 0, errNoDuration
		}
		f, ok := parseMPEGFrame(head)
		if !ok || !f.sameStream(first) || pos+int64(f.length) > end {
			return 0, errNoDuration
		}
		if _, err := br.Discard(f.length); err != nil {
			return 0, errNoDuration
		}
		pos += int64(f.length)
		samples += int64(f.samples)
	}
	return samples * 1000 / int64(first.sampleRate), nil
}
