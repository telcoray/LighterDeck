package engine

import (
	"math"
	"testing"

	"github.com/telcoray/lighterdeck/engine/internal/feed"
)

func TestTwapPlan(t *testing.T) {
	r := &Rule{ruleFields: ruleFields{Created: 1000, Until: 4600, Interval: 30, Qty: 10, Seed: 42}}
	at, size := twapPlan(r)
	check(t, "120 slices", len(at) == 120 && len(size) == 120, len(at))
	sum, avg := 0.0, 10.0/120
	ok := true
	for i := range size {
		sum += size[i]
		ok = ok && size[i] >= avg*0.7-1e-12 && size[i] <= avg*1.3+1e-12
		if i > 0 {
			ok = ok && at[i] > at[i-1]
		}
	}
	check(t, "sizes add up to the whole", math.Abs(sum-10) < 1e-9, sum)
	check(t, "each slice within ±30%, times in order", ok)
	check(t, "first slice at the start, last before the end", at[0] == 1000 && at[119] < 4600, at[0], at[119])
	at2, size2 := twapPlan(r)
	check(t, "same plan from the same seed", at2[50] == at[50] && size2[50] == size[50])
	check(t, "due at the end is the whole", math.Abs(twapDue(r, 4600)-10) < 1e-9)
}

func TestTwapStylePrices(t *testing.T) {
	r := newRig(t, false)
	r.setStats(feed.Stats{Index: 100.5, Mark: 100.5, Bid: 100, Ask: 101})
	price := func(side int, style string, behind bool) float64 {
		p, _ := r.eng.twapPrice(&Rule{ruleFields: ruleFields{MarketID: 1, Side: side, Style: style}}, behind)
		return p
	}
	check(t, "passive buy on the bid", price(1, "passive", false) == 100)
	check(t, "passive sell on the ask", price(-1, "passive", false) == 101)
	check(t, "mid buy", price(1, "mid", false) == 100.5)
	check(t, "aggressive buy one tick under the ask", price(1, "aggressive", false) == 100.9, price(1, "aggressive", false))
	check(t, "aggressive sell one tick over the bid", price(-1, "aggressive", false) == 100.1, price(-1, "aggressive", false))
	check(t, "behind, a buy crosses to the ask", price(1, "passive", true) == 101)
	check(t, "behind, a sell crosses to the bid", price(-1, "passive", true) == 100)
	p, _ := r.eng.twapPrice(&Rule{ruleFields: ruleFields{MarketID: 1, Side: 1, Style: "passive", Cap: 99.5}}, true)
	check(t, "never past the cap", p == 99.5, p)
}

func TestTwapRefusals(t *testing.T) {
	r := newRig(t, false)
	_, err := r.eng.StartWorking("twap", 1, 1, 1, fields("minutes", 0.5, "style", "passive"))
	check(t, "under a minute refused", err != nil)
	_, err = r.eng.StartWorking("twap", 1, 1, 1, fields("minutes", 60, "style", "fast"))
	check(t, "unknown style refused", err != nil)
	_, err = r.eng.StartWorking("twap", 1, 1, 1, fields("minutes", 60, "style", "mid", "interval", 2))
	check(t, "slices under 10 s apart refused", err != nil)
	r.eng.SetArmedQuiet(false)
	_, err = r.eng.StartWorking("twap", 1, 1, 1, fields("minutes", 60, "style", "mid"))
	check(t, "Auto off refused", err != nil)
}

func TestTwapWorksThePlan(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "twap", 1, 10.0, "minutes", 60, "style", "passive")
	r.later(57)
	r.step() // a minute in: a couple of slices are due
	check(t, "one limit on the bid, not post-only", len(r.api.sent) == 1 && r.api.sent[0].Price == 100 && !r.api.sent[0].Post, r.api.sent)
	first := r.api.sent[0].Size
	check(t, "sized to what is due", first >= 0.1 && first < 0.5, first)
	r.later(120)
	r.step()
	check(t, "the order grows as slices come due, still on the bid",
		len(r.api.modSizes) == 1 && r.api.modSizes[0] > first && r.api.moves[0] == 100, r.api.modSizes, r.api.moves)
	r.setBidAsk(100.2, 100.7)
	r.later(5)
	r.step()
	check(t, "it follows the bid", r.api.moves[len(r.api.moves)-1] == 100.2, r.api.moves)
	for i := 0; i < 10; i++ { // nothing filled for 8 minutes: more than 10% of the size is behind
		r.later(27)
		r.step()
	}
	check(t, "behind the plan it crosses to the ask", r.api.moves[len(r.api.moves)-1] == 100.7, r.api.moves)
	total := r.api.modSizes[len(r.api.modSizes)-1]
	r.api.end(1, "filled", total)
	r.later(5)
	r.step()
	check(t, "just filled, nothing more is due yet", len(r.api.sent) == 1 && r.alive(id), r.api.sent)
	for i := 0; i < 4; i++ {
		r.later(27)
		r.step()
	}
	check(t, "as more slices come due the next order goes on", len(r.api.sent) == 2 && r.alive(id), r.api.sent)
	rule := r.eng.Rule(id)
	check(t, "the fill is counted", rule != nil && math.Abs(rule.State.Filled-total) < 1e-9, rule.State.Filled)
}

func TestTwapTimeUp(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "twap", 1, 1.0, "minutes", 1, "style", "passive")
	r.later(61)
	r.step()
	check(t, "time up: all that is left crosses to the ask", len(r.api.sent) == 1 && r.api.sent[0].Size == 1 && r.api.sent[0].Price == 100.5, r.api.sent)
	r.later(TwapGrace)
	r.step()
	check(t, "after the grace it is cancelled", len(r.api.cancels) == 1, r.api.cancels)
	r.step()
	check(t, "and the TWAP ends", !r.alive(id))
}

func TestTwapCancelledByHand(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "twap", -1, 10.0, "minutes", 60, "style", "mid")
	r.later(57)
	r.step()
	check(t, "a sell at the mid", len(r.api.sent) == 1 && r.api.sent[0].Size < 0 && r.api.sent[0].Price == 100.3, r.api.sent)
	r.api.end(1, "canceled", 0)
	r.later(3)
	r.step()
	check(t, "cancelled by hand ends it", !r.alive(id) && len(r.api.sent) == 1)
}

func TestTwapSkipsWhileAway(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "twap", 1, 10.0, "minutes", 60, "style", "passive")
	r.later(57)
	r.step()
	first := r.api.sent[0].Size
	r.later(900) // 15 minutes away
	r.step()
	rule := r.eng.Rule(id)
	check(t, "the slices due while away are skipped", rule.State.Skipped > 1, rule.State.Skipped)
	grown := first
	if len(r.api.modSizes) > 0 {
		grown = r.api.modSizes[len(r.api.modSizes)-1]
	}
	check(t, "the order isn't grown by them", grown < 1, grown)
}

// A slice that just came due rests on the book for its interval, even when it is more than the tolerance.
func TestTwapFreshSliceRests(t *testing.T) {
	r := newRig(t, false)
	r.start(t, "twap", 1, 1.0, "minutes", 1, "style", "passive")
	r.step()
	check(t, "first slice on the bid, not across", len(r.api.sent) == 1 && r.api.sent[0].Price == 100, r.api.sent)
	for i := 0; i < 5; i++ {
		r.later(5)
		r.step()
	}
	check(t, "unfilled past its interval it crosses", r.api.moves[len(r.api.moves)-1] == 100.5, r.api.moves)
}
