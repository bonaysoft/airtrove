package engine

import (
	"fmt"
	"strings"
)

const WebseedRequestChunkSizeEnv = "TORRENT_WEBSEED_REQUEST_CHUNK_SIZE"

const WebseedRequestChunkSize = 1 << 20

func TorrentProcessEnv(environ []string) []string {
	out := append([]string(nil), environ...)
	prefix := WebseedRequestChunkSizeEnv + "="
	for _, entry := range out {
		if strings.HasPrefix(entry, prefix) {
			return out
		}
	}
	return append(out, fmt.Sprintf("%s=%d", WebseedRequestChunkSizeEnv, WebseedRequestChunkSize))
}
