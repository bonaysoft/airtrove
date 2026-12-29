package mediatags

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"
	"math/bits"
)

const (
	ebmlSegment        = 0x18538067
	ebmlInfo           = 0x1549a966
	ebmlCluster        = 0x1f43b675
	ebmlTimestampScale = 0x2ad7b1
	ebmlDuration       = 0x4489

	defaultTimestampScale = 1_000_000

	maxElementsBeforeInfo = 1000
	maxInfoBytes          = 1 << 20
)

type ebmlElement struct {
	id      uint64
	size    int64
	unsized bool
}

func readVint(r io.Reader, keepMarker bool) (value uint64, allOnes bool, err error) {
	buf := make([]byte, 8)
	if _, err := io.ReadFull(r, buf[:1]); err != nil {
		return 0, false, err
	}
	length := bits.LeadingZeros8(buf[0]) + 1
	if length > 8 {
		return 0, false, errNoDuration
	}
	if _, err := io.ReadFull(r, buf[1:length]); err != nil {
		return 0, false, err
	}
	for _, b := range buf[:length] {
		value = value<<8 | uint64(b)
	}
	mask := uint64(1)<<(7*length) - 1
	if keepMarker {
		return value, false, nil
	}
	return value & mask, value&mask == mask, nil
}

func readElement(r io.Reader) (ebmlElement, error) {
	id, _, err := readVint(r, true)
	if err != nil {
		return ebmlElement{}, err
	}
	size, unsized, err := readVint(r, false)
	if err != nil {
		return ebmlElement{}, err
	}
	return ebmlElement{id: id, size: int64(size), unsized: unsized}, nil
}

func matroskaDuration(r io.ReadSeeker) (int64, error) {
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return 0, err
	}
	header, err := readElement(r)
	if err != nil {
		return 0, err
	}
	if _, err := r.Seek(header.size, io.SeekCurrent); err != nil {
		return 0, err
	}
	segment, err := readElement(r)
	if err != nil {
		return 0, err
	}
	if segment.id != ebmlSegment {
		return 0, errNoDuration
	}
	for range maxElementsBeforeInfo {
		element, err := readElement(r)
		if err != nil {
			return 0, err
		}
		if element.id == ebmlInfo && element.size <= maxInfoBytes {
			info := make([]byte, element.size)
			if _, err := io.ReadFull(r, info); err != nil {
				return 0, err
			}
			return segmentDuration(bytes.NewReader(info))
		}
		if element.id == ebmlCluster || element.unsized {
			return 0, errNoDuration
		}
		if _, err := r.Seek(element.size, io.SeekCurrent); err != nil {
			return 0, err
		}
	}
	return 0, errNoDuration
}

func segmentDuration(info io.Reader) (int64, error) {
	scale := float64(defaultTimestampScale)
	var ticks float64
	for {
		element, err := readElement(info)
		if err == io.EOF {
			break
		}
		if err != nil {
			return 0, err
		}
		if element.id != ebmlTimestampScale && element.id != ebmlDuration {
			if _, err := io.CopyN(io.Discard, info, element.size); err != nil {
				return 0, err
			}
			continue
		}
		if element.size < 1 || element.size > 8 {
			return 0, errNoDuration
		}
		data := make([]byte, 8)
		if _, err := io.ReadFull(info, data[8-element.size:]); err != nil {
			return 0, err
		}
		raw := binary.BigEndian.Uint64(data)
		switch {
		case element.id == ebmlTimestampScale:
			scale = float64(raw)
		case element.size == 4:
			ticks = float64(math.Float32frombits(uint32(raw)))
		case element.size == 8:
			ticks = math.Float64frombits(raw)
		default:
			return 0, errNoDuration
		}
	}
	ms := ticks * scale / 1e6
	if !(ms > 0) || ms > math.MaxInt64/2 {
		return 0, errNoDuration
	}
	return int64(ms), nil
}
