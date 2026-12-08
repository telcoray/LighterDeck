package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
)

// ---------- TWAP worked by the engine ----------
// The size is spread over the time in slices of random size (±30%) at random gaps (±40%), the same plan every time
// from the rule's seed. One limit order works it: it grows as slices come due and its price follows the book, by
// style: passive on the own side's best price, mid at the middle of the spread, aggressive one tick inside it. When
// it falls behind the plan by more than the style allows it crosses the spread, and so does all of what is left once
// the time is up; after TwapGrace what still hasn't filled is cancelled. Away (or with Auto off) for more than
// TwapStale, the slices that came due meanwhile are skipped, not sent all at once. As chase and iceberg: never past
// the price cap nor IndexBound from the index, and cancelling the order by hand ends it.

const (
	TwapMinSeconds  = 60.0
	TwapMaxSeconds  = 86400.0
	TwapMinInterval = 10.0  // seconds between slices at the least
	TwapMaxSlices   = 120   // the default interval spreads the time over this many slices
	TwapSizeJitter  = 0.3   // each slice ±30% of the average
	TwapTimeJitter  = 0.4   // each gap ±40% of the average
	TwapReprice     = 5.0   // seconds between two modifies of the order
	TwapStale       = 300.0 // away longer than this: the slices due meanwhile are skipped
	TwapGrace       = 60.0  // after the end, this long to fill what is left before it is cancelled
	TwapLastSave    = 30.0  // how often the time of the last pass is kept on disk
)

// how far behind the plan each style may fall, as a share of the size, before it crosses the spread
var twapTolerance = map[string]float64{"passive": 0.10, "mid": 0.05, "aggressive": 0.01}

// twapFields fills in a new TWAP's plan: its end ("minutes" from now), style, interval and seed.
func (e *Engine) twapFields(add map[string]json.RawMessage) error {
	var minutes, interval float64
	var style string
	_ = json.Unmarshal(add["minutes"], &minutes)
	_ = json.Unmarshal(add["interval"], &interval)
	_ = json.Unmarshal(add["style"], &style)
	delete(add, "minutes")
	secs := minutes * 60
	if !(secs >= TwapMinSeconds && secs <= TwapMaxSeconds) {
		return &ValueError{"a TWAP lasts from 1 minute to 24 hours"}
	}
	if _, ok := twapTolerance[style]; !ok {
		return &ValueError{"unknown TWAP style"}
	}
	if interval == 0 {
		interval = math.Max(TwapMinInterval, secs/TwapMaxSlices)
	}
	if interval < TwapMinInterval || interval > secs {
		return &ValueError{fmt.Sprintf("a TWAP's slices are %g seconds apart at the least", TwapMinInterval)}
	}
	add["until"], add["interval"], add["seed"] = raw(e.now()+secs), raw(interval), raw(int64(e.random()*1e15)+1)
	return nil
}

// balanced draws n values in [-1, 1] that add up to 0.
func balanced(rng *rand.Rand, n int) []float64 {
	v, mean := make([]float64, n), 0.0
	for i := range v {
		v[i] = 2*rng.Float64() - 1
		mean += v[i] / float64(n)
	}
	top := 1.0
	for i := range v {
		v[i] -= mean
		top = math.Max(top, math.Abs(v[i]))
	}
	for i := range v {
		v[i] /= top
	}
	return v
}

// twapPlan: when each slice comes due and its size, adding up to the whole size; the first is due at the start.
func twapPlan(r *Rule) (at, size []float64) {
	dur := r.Until - r.Created
	n := int(math.Round(dur / r.Interval))
	if n < 1 {
		n = 1
	}
	rng := rand.New(rand.NewSource(r.Seed))
	sj, tj := balanced(rng, n), balanced(rng, n)
	gaps, sum := make([]float64, n), 0.0
	for i := range gaps {
		gaps[i] = 1 + TwapTimeJitter*tj[i]
		sum += gaps[i]
	}
	at, size = make([]float64, n), make([]float64, n)
	acc := 0.0
	for i := 0; i < n; i++ {
		at[i] = r.Created + dur*acc/sum
		acc += gaps[i]
		size[i] = r.Qty / float64(n) * (1 + TwapSizeJitter*sj[i])
	}
	return at, size
}

// twapDue: how much the plan wants done by t.
func twapDue(r *Rule, t float64) float64 {
	at, size := twapPlan(r)
	due := 0.0
	for i := range at {
		if at[i] <= t {
			due += size[i]
		}
	}
	return math.Min(due, r.Qty)
}

// twapPrice: where the order goes now, by style, or across the spread when behind; ok false without a book.
func (e *Engine) twapPrice(r *Rule, behind bool) (float64, bool) {
	mid, side := r.MarketID, r.Side
	bid, ask := e.best(mid, 1), e.best(mid, -1)
	if bid <= 0 || ask <= 0 || bid > ask {
		return 0, false
	}
	tick := math.Pow10(-e.api.Market(mid).PriceDecimals)
	var p float64
	switch {
	case behind && side > 0:
		p = ask
	case behind:
		p = bid
	case r.Style == "mid" && side > 0:
		p = math.Floor((bid+ask)/2/tick) * tick
	case r.Style == "mid":
		p = math.Ceil((bid+ask)/2/tick) * tick
	case r.Style == "aggressive" && side > 0:
		p = math.Max(bid, ask-tick)
	case r.Style == "aggressive":
		p = math.Min(ask, bid+tick)
	case side > 0:
		p = bid
	default:
		p = ask
	}
	if r.Cap != 0 {
		if side > 0 {
			p = math.Min(p, r.Cap)
		} else {
			p = math.Max(p, r.Cap)
		}
	}
	p, ok := e.indexCap(mid, side, p)
	if !ok {
		return 0, false
	}
	return e.roundPrice(mid, p), true
}

func (e *Engine) twap(ctx context.Context, r *Rule) (bool, error) {
	st, mid := &r.State, r.MarketID
	m := e.api.Market(mid)
	now := e.now()
	changed := false

	// the order on the book: how far it got, or how it ended
	if st.Coi != 0 && (st.OrderIndex == nil || now-st.Checked >= WorkingCheck) {
		act, out, err := e.readWorking(ctx, r)
		if err != nil {
			return true, err
		}
		changed = true
		if out != nil {
			switch out.Status {
			case "filled", "canceled-expired", "canceled-post-only": // it goes on with the next order
			default:
				if st.Expiring {
					e.endWorking(r, fmt.Sprintf("time up: %s of %s filled", G(st.Filled), G(r.Qty)), "warning")
				} else {
					e.endWorking(r, fmt.Sprintf("order %s, %s of %s filled", out.Status, G(st.Filled), G(r.Qty)), "warning")
				}
				return true, nil
			}
		} else if act == nil {
			return !e.has(r.ID), nil
		}
	}
	open := st.Coi != 0
	left := m.RoundSize(r.Qty - st.Filled - st.Skipped)
	if !open && left < math.Pow10(-m.SizeDecimals)/2 {
		e.endWorking(r, fmt.Sprintf("done: %s filled", G(st.Filled)), "warning")
		return true, nil
	}

	// away for a while: what came due meanwhile is skipped rather than sent at once
	if st.Last != 0 && now-st.Last > TwapStale {
		skip := m.RoundSize(twapDue(r, math.Min(now, r.Until)-r.Interval) - twapDue(r, st.Last))
		if open {
			skip = math.Min(skip, left-(st.Done+st.Remaining))
		} else {
			skip = math.Min(skip, left)
		}
		if skip > 0 {
			st.Skipped = m.RoundSize(st.Skipped + skip)
			left = m.RoundSize(left - skip)
			e.note(fmt.Sprintf("%s: away %s s, %s skipped", e.describe(r), G(math.Round(now-st.Last)), G(skip)), "warning", r)
		}
		st.Last = 0
	}
	if now-st.Last >= TwapLastSave {
		st.Last, changed = now, true
	}

	final := now >= r.Until
	if final && now >= r.Until+TwapGrace { // what is left is cancelled
		if !open {
			e.endWorking(r, fmt.Sprintf("time up: %s of %s filled", G(st.Filled), G(r.Qty)), "warning")
			return true, nil
		}
		if !st.Expiring && st.OrderIndex != nil {
			st.Expiring, st.Checked = true, 0
			oi := *st.OrderIndex
			return true, e.io(func() error { return e.api.CancelOrder(ctx, mid, oi) })
		}
		return changed, nil
	}

	// what the plan wants done by now; the order on the book is sized to the part not yet filled before it
	due := left
	if !final {
		due = math.Min(left, m.RoundSize(twapDue(r, now)-st.Filled-st.Skipped))
	}
	if due <= 0 {
		return changed, nil
	}
	done := 0.0
	if open {
		done = st.Done
	}
	// behind: what came due at least an interval ago and still isn't filled, past the style's tolerance (a slice
	// that just came due gets its interval to fill on the book)
	lag := twapDue(r, now-r.Interval) - st.Filled - st.Skipped - done
	behind := final || lag > twapTolerance[r.Style]*r.Qty
	price, ok := e.twapPrice(r, behind)
	if !ok || (!e.bookFresh(mid) && now-float64(e.prices.UpdatedAt().UnixNano())/1e9 > 15) {
		return changed, nil
	}
	least := math.Max(m.MinBase, m.MinQuote/price)

	if !open {
		if due < least {
			if final {
				e.endWorking(r, fmt.Sprintf("time up: %s left, under Lighter's minimum", G(due)), "warning")
				return true, nil
			}
			return changed, nil // it waits for more slices to come due
		}
		if err := e.sendWorking(ctx, r, due, price, false); err != nil {
			return true, err
		}
		st.Slices++
		if st.Slices == 1 {
			e.note(fmt.Sprintf("%s: started at %s", e.describe(r), G(price)), "info", r)
		}
		return true, nil
	}

	// the order on the book grows with the plan and follows the book, a modify at most every TwapReprice
	if st.Expiring || st.OrderIndex == nil || now-st.Moved < TwapReprice {
		return changed, nil
	}
	total := m.RoundSize(st.Done + st.Remaining)
	size := math.Max(due, total)
	if size == total && price == st.Price {
		return changed, nil
	}
	if err := e.priceGuard(mid, r.Side, price); err != nil {
		return true, err
	}
	st.Moved = now
	oi := *st.OrderIndex
	if err := e.io(func() error { return e.api.ModifyOrder(ctx, mid, oi, size, price) }); err != nil {
		st.Checked = 0 // it may have filled meanwhile: look before trying again
		return true, err
	}
	st.Price, st.Remaining = price, m.RoundSize(size-st.Done)
	return true, nil
}
