package lighter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

var (
	errWSNotConnected = errors.New("tx websocket not connected")
	errWSAmbiguous    = errors.New("ws/sendtx: outcome unknown")
)

type wsTxReply struct {
	txHash   string
	txHashes []string
	err      error
}

// txSocket keeps a persistent WebSocket to Lighter's /stream for low-latency jsonapi/sendtx and jsonapi/sendtxbatch.
// When disconnected, Send returns errWSNotConnected so callers can fall back to REST without risk of double-sending.
type txSocket struct {
	mu      sync.Mutex
	wmu     sync.Mutex
	conn    *websocket.Conn
	pending map[string]chan wsTxReply
	seq     atomic.Uint64
	started atomic.Bool
}

func newTxSocket() *txSocket {
	return &txSocket{pending: map[string]chan wsTxReply{}}
}

func (s *txSocket) start(ctx context.Context, wsURL string) {
	if !s.started.CompareAndSwap(false, true) {
		return
	}
	go s.run(ctx, wsURL)
}

func (s *txSocket) run(ctx context.Context, wsURL string) {
	backoff := time.Second
	for ctx.Err() == nil {
		t0 := time.Now()
		err := s.dialAndServe(ctx, wsURL)
		if ctx.Err() != nil {
			return
		}
		if time.Since(t0) > 15*time.Second {
			backoff = time.Second
		}
		slog.Debug("tx websocket disconnected; reconnecting", "err", err, "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 5*time.Second {
			backoff *= 2
			if backoff > 5*time.Second {
				backoff = 5 * time.Second
			}
		}
	}
}

func (s *txSocket) dialAndServe(ctx context.Context, wsURL string) error {
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	conn, _, err := websocket.Dial(dctx, wsURL, nil)
	cancel()
	if err != nil {
		return err
	}
	conn.SetReadLimit(1 << 20)

	s.mu.Lock()
	s.conn = conn
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		if s.conn == conn {
			s.conn = nil
		}
		pending := s.pending
		s.pending = map[string]chan wsTxReply{}
		s.mu.Unlock()
		_ = conn.CloseNow()
		for _, ch := range pending {
			ch <- wsTxReply{err: fmt.Errorf("%w: tx websocket closed before reply", errWSAmbiguous)}
		}
	}()

	pctx, stopPing := context.WithCancel(ctx)
	defer stopPing()
	go func() {
		t := time.NewTicker(10 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pctx.Done():
				return
			case <-t.C:
				c, cancel := context.WithTimeout(pctx, 10*time.Second)
				if err := conn.Ping(c); err != nil && pctx.Err() == nil {
					_ = conn.CloseNow()
				}
				cancel()
			}
		}
	}()

	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		var msg struct {
			Type    string `json:"type"`
			ID      any    `json:"id"`
			Code    *int   `json:"code"`
			Message string `json:"message"`
			TxHash  any    `json:"tx_hash"`
			Error   *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
			Data *struct {
				Code    *int   `json:"code"`
				Message string `json:"message"`
				TxHash  any    `json:"tx_hash"`
			} `json:"data"`
		}
		if json.Unmarshal(raw, &msg) != nil {
			continue
		}
		if msg.Type == "ping" {
			_ = s.writeJSON(ctx, conn, map[string]string{"type": "pong"})
			continue
		}
		if msg.ID == nil {
			continue
		}
		id := fmt.Sprint(msg.ID)
		s.mu.Lock()
		ch, ok := s.pending[id]
		if ok {
			delete(s.pending, id)
		}
		s.mu.Unlock()
		if !ok {
			continue
		}
		ch <- parseWSTxReply(msg.Code, msg.Message, msg.TxHash, msg.Error, msg.Data)
	}
}

func parseWSTxReply(
	code *int, message string, txHash any,
	errObj *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	},
	data *struct {
		Code    *int   `json:"code"`
		Message string `json:"message"`
		TxHash  any    `json:"tx_hash"`
	},
) wsTxReply {
	if errObj != nil {
		msg := errObj.Message
		if msg == "" {
			msg = "ws tx error"
		}
		return wsTxReply{err: &apiError{"ws/sendtx", fmt.Sprintf("%d %s", errObj.Code, msg)}}
	}
	if data != nil {
		if code == nil {
			code = data.Code
		}
		if message == "" {
			message = data.Message
		}
		if txHash == nil {
			txHash = data.TxHash
		}
	}
	if code != nil && *code != 200 {
		return wsTxReply{err: &apiError{"ws/sendtx", fmt.Sprintf("%d %s", *code, message)}}
	}
	rep := wsTxReply{}
	switch v := txHash.(type) {
	case string:
		rep.txHash = v
	case []any:
		for _, item := range v {
			if hs, ok := item.(string); ok {
				rep.txHashes = append(rep.txHashes, hs)
			}
		}
	}
	return rep
}

func (s *txSocket) writeJSON(ctx context.Context, conn *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, b)
}

func (s *txSocket) send(ctx context.Context, msgType string, data map[string]any) (wsTxReply, error) {
	id := strconv.FormatUint(s.seq.Add(1), 10)
	data["id"] = id
	ch := make(chan wsTxReply, 1)

	s.mu.Lock()
	conn := s.conn
	if conn == nil {
		s.mu.Unlock()
		return wsTxReply{}, errWSNotConnected
	}
	s.pending[id] = ch
	s.mu.Unlock()

	if err := s.writeJSON(ctx, conn, map[string]any{"type": msgType, "data": data}); err != nil {
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		_ = conn.CloseNow()
		return wsTxReply{}, errWSNotConnected
	}

	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	select {
	case rep := <-ch:
		return rep, rep.err
	case <-ctx.Done():
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return wsTxReply{}, ctx.Err()
	case <-timer.C:
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return wsTxReply{}, fmt.Errorf("%w: timeout waiting for reply", errWSAmbiguous)
	}
}

// Connected reports whether the tx WebSocket is currently open (tests / diagnostics).
func (s *txSocket) connected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn != nil
}
