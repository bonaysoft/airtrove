package mediatags

import (
	"encoding/binary"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/dhowden/tag"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

type Facts struct {
	Tags       *protocol.FileTags
	DurationMs *int64
}

func Read(path string) Facts {
	f, err := os.Open(path)
	if err != nil {
		return Facts{}
	}
	defer f.Close()
	return Facts{Tags: readTags(f), DurationMs: readDuration(f)}
}

func readTags(r io.ReadSeeker) *protocol.FileTags {
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	m, err := tag.ReadFrom(r)
	if err != nil {
		return nil
	}
	disc, _ := m.Disc()
	track, _ := m.Track()
	if m.Format() == tag.VORBIS {
		disc, track = vorbisNumber(m, "discnumber"), vorbisNumber(m, "tracknumber")
	}
	tags := protocol.FileTags{
		Album:       strings.TrimSpace(m.Album()),
		AlbumArtist: strings.TrimSpace(m.AlbumArtist()),
		Artist:      strings.TrimSpace(m.Artist()),
		Title:       strings.TrimSpace(m.Title()),
		DiscNumber:  max(disc, 0),
		TrackNumber: max(track, 0),
	}
	if tags == (protocol.FileTags{}) {
		return nil
	}
	return &tags
}

func vorbisNumber(m tag.Metadata, field string) int {
	value, _ := m.Raw()[field].(string)
	number, _, _ := strings.Cut(strings.TrimSpace(value), "/")
	n, err := strconv.Atoi(strings.TrimSpace(number))
	if err != nil {
		return 0
	}
	return n
}

func readDuration(r io.ReadSeeker) *int64 {
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	head := make([]byte, 10)
	if _, err := io.ReadFull(r, head); err != nil {
		return nil
	}
	var ms int64
	var err error
	switch {
	case string(head[:4]) == "fLaC":
		ms, err = flacDuration(r, 0)
	case string(head[:3]) == "ID3":
		start := id3v2Size(head)
		if tagAt(r, start, "fLaC") {
			ms, err = flacDuration(r, start)
		} else {
			ms, err = mp3Duration(r, start)
		}
	case string(head[4:8]) == "ftyp":
		if _, err = r.Seek(0, io.SeekStart); err == nil {
			ms, err = mp4Duration(r, -1)
		}
	case string(head[:4]) == "\x1a\x45\xdf\xa3":
		ms, err = matroskaDuration(r)
	case head[0] == 0xff && head[1]&0xe0 == 0xe0:
		ms, err = mp3Duration(r, 0)
	default:
		return nil
	}
	if err != nil || ms <= 0 {
		return nil
	}
	return &ms
}

var errNoDuration = errors.New("no duration")

func id3v2Size(head []byte) int64 {
	size := int64(head[6]&0x7f)<<21 | int64(head[7]&0x7f)<<14 | int64(head[8]&0x7f)<<7 | int64(head[9]&0x7f)
	size += 10
	if head[5]&0x10 != 0 {
		size += 10
	}
	return size
}

func flacDuration(r io.ReadSeeker, start int64) (int64, error) {
	if _, err := r.Seek(start, io.SeekStart); err != nil {
		return 0, err
	}
	header := make([]byte, 8)
	if _, err := io.ReadFull(r, header); err != nil {
		return 0, err
	}
	if string(header[:4]) != "fLaC" || header[4]&0x7f != 0 {
		return 0, errNoDuration
	}
	info := make([]byte, 34)
	if _, err := io.ReadFull(r, info); err != nil {
		return 0, err
	}
	packed := binary.BigEndian.Uint64(info[10:18])
	sampleRate := packed >> 44
	totalSamples := packed & (1<<36 - 1)
	if sampleRate == 0 || totalSamples == 0 {
		return 0, errNoDuration
	}
	return int64(totalSamples * 1000 / sampleRate), nil
}

func mp4Duration(r io.ReadSeeker, end int64) (int64, error) {
	for {
		start, err := r.Seek(0, io.SeekCurrent)
		if err != nil {
			return 0, err
		}
		if end >= 0 && start+8 > end {
			return 0, errNoDuration
		}
		header := make([]byte, 8)
		if _, err := io.ReadFull(r, header); err != nil {
			return 0, errNoDuration
		}
		size := int64(binary.BigEndian.Uint32(header[:4]))
		name := string(header[4:8])
		headerLen := int64(8)
		switch size {
		case 1:
			large := make([]byte, 8)
			if _, err := io.ReadFull(r, large); err != nil {
				return 0, err
			}
			size = int64(binary.BigEndian.Uint64(large))
			headerLen = 16
		case 0:
			if name != "moov" {
				return 0, errNoDuration
			}
			size = -1
		}
		if size >= 0 && size < headerLen {
			return 0, errNoDuration
		}
		atomEnd := start + size
		if size < 0 {
			atomEnd = -1
		}
		switch name {
		case "moov":
			return mp4Duration(r, atomEnd)
		case "mvhd":
			return mvhdDuration(r)
		}
		if size < 0 {
			return 0, errNoDuration
		}
		if _, err := r.Seek(atomEnd, io.SeekStart); err != nil {
			return 0, err
		}
	}
}

func mvhdDuration(r io.Reader) (int64, error) {
	versionAndFlags := make([]byte, 4)
	if _, err := io.ReadFull(r, versionAndFlags); err != nil {
		return 0, err
	}
	var timescale, duration uint64
	if versionAndFlags[0] == 1 {
		body := make([]byte, 28)
		if _, err := io.ReadFull(r, body); err != nil {
			return 0, err
		}
		timescale = uint64(binary.BigEndian.Uint32(body[16:20]))
		duration = binary.BigEndian.Uint64(body[20:28])
	} else {
		body := make([]byte, 16)
		if _, err := io.ReadFull(r, body); err != nil {
			return 0, err
		}
		timescale = uint64(binary.BigEndian.Uint32(body[8:12]))
		duration = uint64(binary.BigEndian.Uint32(body[12:16]))
	}
	if timescale == 0 || duration == 0 || duration == 1<<32-1 || duration == 1<<64-1 {
		return 0, errNoDuration
	}
	return int64(duration * 1000 / timescale), nil
}
