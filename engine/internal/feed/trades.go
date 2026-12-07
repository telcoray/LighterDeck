package feed

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"
)

type tradeListener struct {
	account int64
	fn      func(int)
}

// AccountTrades follows Lighter's public account_all_trades/{account} WebSocket channel for active accounts
// and notifies listeners with the traded market ID on every fill.
type AccountTrades struct {
	mu        sync.Mutex
	listeners map[int]tradeListener
	nextID    int
	counts    map[int64]int // account -> number of listeners
	subbed    map[int64]bool
	syncCh    chan struct{}
}

func NewAccountTrades() *AccountTrades {
	return &AccountTrades{
		listeners: map[int]tradeListener{},
		counts:    map[int64]int{},
		subbed:    map[int64]bool{},
		syncCh:    make(chan struct{}, 1),
	}
}

func (a *AccountTrades) signalSync() {
	select {
	case a.syncCh <- struct{}{}:
	default:
	}
}

// Watch subscribes to fills for account; fn is called with each traded market ID (must not block).
func (a *AccountTrades) Watch(account int64, fn func(int)) int {
	a.mu.Lock()
	a.nextID++
	id := a.nextID
	a.listeners[id] = tradeListener{account: account, fn: fn}
	a.counts[account]++
	a.mu.Unlock()
	a.signalSync()
	return id
}

// Unwatch removes a listener previously registered with Watch.
func (a *AccountTrades) Unwatch(id int) {
	if id == 0 {
		return
	}
	a.mu.Lock()
	if l, ok := a.listeners[id]; ok {
		delete(a.listeners, id)
		a.counts[l.account]--
		if a.counts[l.account] <= 0 {
			delete(a.counts, l.account)
		}
	}
	a.mu.Unlock()
	a.signalSync()
}

// Run maintains the WebSocket and account subscriptions until ctx ends.
func (a *AccountTrades) Run(ctx context.Context, wsURL string) {
	backoff := 2 * time.Second
	for ctx.Err() == nil {
		// Wait until at least one account is watched before dialing.
		for ctx.Err() == nil && !a.hasWatched() {
			select {
			case <-ctx.Done():
				return
			case <-a.syncCh:
			}
		}
		if ctx.Err() != nil {
			return
		}
		t0 := time.Now()
		err := a.runOnce(ctx, wsURL)
		if ctx.Err() != nil {
			return
		}
		if time.Since(t0) > 15*time.Second {
			backoff = 2 * time.Second
		}
		slog.Debug("account trades websocket closed; reconnecting", "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 15*time.Second {
			backoff *= 2
		}
	}
}

func (a *AccountTrades) hasWatched() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.counts) > 0
}

func (a *AccountTrades) runOnce(ctx context.Context, wsURL string) error {
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	return stream(sctx, wsURL, func(send func(any) error) error {
		a.mu.Lock()
		a.subbed = map[int64]bool{}
		a.mu.Unlock()
		if err := a.syncSubs(send); err != nil {
			return err
		}
		go func() {
			for {
				select {
				case <-sctx.Done():
					return
				case <-a.syncCh:
					if err := a.syncSubs(send); err != nil {
						cancel()
						return
					}
				}
			}
		}()
		return nil
	}, func(_ func(any) error, raw []byte) {
		a.On(raw)
	})
}

func (a *AccountTrades) syncSubs(send func(any) error) error {
	a.mu.Lock()
	var add, rem []int64
	for acc := range a.counts {
		if !a.subbed[acc] {
			add = append(add, acc)
		}
	}
	for acc := range a.subbed {
		if a.counts[acc] == 0 {
			rem = append(rem, acc)
		}
	}
	a.mu.Unlock()
	for _, acc := range add {
		if err := send(map[string]string{"type": "subscribe", "channel": fmt.Sprintf("account_all_trades/%d", acc)}); err != nil {
			return err
		}
		a.mu.Lock()
		a.subbed[acc] = true
		a.mu.Unlock()
	}
	for _, acc := range rem {
		if err := send(map[string]string{"type": "unsubscribe", "channel": fmt.Sprintf("account_all_trades/%d", acc)}); err != nil {
			return err
		}
		a.mu.Lock()
		delete(a.subbed, acc)
		a.mu.Unlock()
	}
	return nil
}

// On handles one raw JSON message from Lighter's WebSocket.
func (a *AccountTrades) On(raw []byte) {
	var msg struct {
		Type    string                     `json:"type"`
		Channel string                     `json:"channel"`
		Trades  map[string][]json.RawMessage `json:"trades"`
	}
	if json.Unmarshal(raw, &msg) != nil || msg.Type != "update/account_all_trades" || len(msg.Trades) == 0 {
		return
	}
	acc, ok := parseAccountChannel(msg.Channel)
	if !ok {
		return
	}
	mids := make([]int, 0, len(msg.Trades))
	for k, list := range msg.Trades {
		if len(list) == 0 {
			continue
		}
		if id, err := strconv.Atoi(k); err == nil {
			mids = append(mids, id)
		}
	}
	if len(mids) == 0 {
		return
	}
	a.mu.Lock()
	var fns []func(int)
	for _, l := range a.listeners {
		if l.account == acc {
			fns = append(fns, l.fn)
		}
	}
	a.mu.Unlock()
	for _, fn := range fns {
		for _, mid := range mids {
			fn(mid)
		}
	}
}

func parseAccountChannel(ch string) (int64, bool) {
	for _, sep := range []string{":", "/"} {
		if i := strings.LastIndex(ch, sep); i >= 0 {
			if acc, err := strconv.ParseInt(ch[i+1:], 10, 64); err == nil && acc > 0 {
				return acc, true
			}
		}
	}
	return 0, false
}
