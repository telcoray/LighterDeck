package risk

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/telcoray/lighterdeck/engine/internal/feed"
	"github.com/telcoray/lighterdeck/engine/internal/lighter"
)

type source map[int]*lighter.Market

func (s source) Market(id int) *lighter.Market              { return s[id] }
func (s source) DailyPnL(context.Context) (*float64, error) { return nil, nil }

// The cases are worked out by hand and shared with tests/offline/test_stop_liq.py.
func TestStopPastLiquidation(t *testing.T) {
	raw, err := os.ReadFile("testdata/liquidation.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name                                           string
		Side                                           int
		Size, Price, Mark, Mmf, Equity, Lev, Held, Liq float64
		Cross                                          bool
		HeldEntry                                      float64 `json:"held_entry"`
		HeldMargin                                     float64 `json:"held_margin"`
		OtherValue                                     float64 `json:"other_value"`
		OtherMmf                                       float64 `json:"other_mmf"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		src := source{1: {ID: 1, Symbol: "BTC", MinBase: 0.001, MinQuote: 1, MMF: c.Mmf}, 2: {ID: 2, Symbol: "ETH", MMF: c.OtherMmf}}
		prices := feed.NewPrices(nil)
		prices.Set(1, feed.Stats{Mark: c.Mark, Bid: c.Mark, Ask: c.Mark}, time.Now())
		acc := &lighter.Account{TotalValue: c.Equity, Available: c.Equity, Settings: map[int]lighter.Setting{1: {Leverage: c.Lev, Cross: c.Cross}}}
		if c.Held != 0 {
			acc.Positions = append(acc.Positions, lighter.Position{MarketID: 1, Size: c.Held, Entry: c.HeldEntry, Margin: c.HeldMargin, Cross: c.Cross})
		}
		if c.OtherValue != 0 {
			acc.Positions = append(acc.Positions, lighter.Position{MarketID: 2, Size: 1, Value: c.OtherValue, Cross: true})
		}
		g := NewGuard(src, prices, "")
		review := func(stop float64) error {
			return g.Review(context.Background(), acc, 1, c.Side, c.Size, c.Price, &stop, nil)
		}
		s := float64(c.Side)
		if c.Liq == 0 { // nothing to compare with: a stop far away goes
			if err := review(c.Price * (1 - s*0.9)); err != nil {
				t.Errorf("%s: %v", c.Name, err)
			}
			continue
		}
		if err := review(c.Liq + s*0.01); err != nil {
			t.Errorf("%s: a stop just inside is refused: %v", c.Name, err)
		}
		var b *Blocked
		if err := review(c.Liq - s*0.01); !errors.As(err, &b) || !strings.Contains(err.Error(), "liquid") {
			t.Errorf("%s: a stop just past goes: %v", c.Name, err)
		}
		if err := g.Review(context.Background(), acc, 1, c.Side, c.Size, c.Price, nil, nil); err != nil {
			t.Errorf("%s: no stop, no check: %v", c.Name, err)
		}
	}
	if math.IsNaN(liquidationAfter(&Proposal{Account: &lighter.Account{}, Market: &lighter.Market{ID: 1, MMF: 0.02}, Side: 1})) {
		t.Error("NaN on an empty order")
	}
}
