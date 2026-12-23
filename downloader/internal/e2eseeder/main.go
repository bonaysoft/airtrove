package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/peer_protocol"
	"github.com/anacrolix/torrent/storage"
	"golang.org/x/time/rate"
)

func main() {
	file := flag.String("file", "", "the file to seed")
	pieceLength := flag.Int64("piece-length", 256<<10, "the torrent's piece length in bytes")
	bytesPerSecond := flag.Int("rate", 768<<10, "the upload rate in bytes per second")
	flag.Parse()
	if err := run(*file, *pieceLength, *bytesPerSecond); err != nil {
		fmt.Fprintln(os.Stderr, "e2eseeder:", err)
		os.Exit(1)
	}
}

func run(file string, pieceLength int64, bytesPerSecond int) error {
	if file == "" {
		return fmt.Errorf("-file is required")
	}
	path, err := filepath.Abs(file)
	if err != nil {
		return err
	}
	info := metainfo.Info{PieceLength: pieceLength}
	if err := info.BuildFromFilePath(path); err != nil {
		return fmt.Errorf("build torrent: %w", err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		return fmt.Errorf("encode torrent: %w", err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes}

	stateDir, err := os.MkdirTemp("", "e2eseeder-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stateDir)

	out := &lines{w: os.Stdout}
	cfg := torrent.NewDefaultClientConfig()
	cfg.DataDir = stateDir
	cfg.DefaultStorage = storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir:   filepath.Dir(path),
		PieceCompletion: storage.NewMapPieceCompletion(),
	})
	cfg.Seed = true
	cfg.NoDHT = true
	cfg.DisableTrackers = true
	cfg.NoDefaultPortForwarding = true
	cfg.DisableIPv6 = true
	cfg.DisableUTP = true
	cfg.ListenHost = func(string) string { return "127.0.0.1" }
	cfg.ListenPort = 0
	limiter := rate.NewLimiter(rate.Limit(bytesPerSecond), 64<<10)
	cfg.UploadRateLimiter = limiter
	cfg.Slogger = slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg.Callbacks.ReadMessage = func(_ *torrent.PeerConn, msg *peer_protocol.Message) {
		switch msg.Type {
		case peer_protocol.Have:
			out.print(map[string]any{"served": msg.Index})
		case peer_protocol.Bitfield:
			for index, have := range msg.Bitfield {
				if have {
					out.print(map[string]any{"served": index})
				}
			}
		}
	}

	client, err := torrent.NewClient(cfg)
	if err != nil {
		return fmt.Errorf("start client: %w", err)
	}
	defer client.Close()
	t, err := client.AddTorrent(&mi)
	if err != nil {
		return fmt.Errorf("add torrent: %w", err)
	}
	if err := t.VerifyDataContext(context.Background()); err != nil {
		return fmt.Errorf("verify data: %w", err)
	}
	if !t.Complete().Bool() {
		return fmt.Errorf("the file does not match its torrent: %d bytes missing", t.BytesMissing())
	}

	addr, ok := client.ListenAddrs()[0].(*net.TCPAddr)
	if !ok {
		return fmt.Errorf("no TCP listener")
	}
	out.print(map[string]any{
		"infoHash":    t.InfoHash().HexString(),
		"peer":        fmt.Sprintf("127.0.0.1:%d", addr.Port),
		"pieceLength": pieceLength,
	})

	go func() {
		commands := bufio.NewScanner(os.Stdin)
		for commands.Scan() {
			if commands.Text() == "unthrottle" {
				limiter.SetLimit(rate.Inf)
			}
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	return nil
}

type lines struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lines) print(value any) {
	data, _ := json.Marshal(value)
	l.mu.Lock()
	defer l.mu.Unlock()
	_, _ = l.w.Write(append(data, '\n'))
}
