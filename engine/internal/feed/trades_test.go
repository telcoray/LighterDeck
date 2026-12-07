package feed

import "testing"

func TestAccountTradesOn(t *testing.T) {
	at := NewAccountTrades()
	var got []int
	id := at.Watch(42, func(mid int) { got = append(got, mid) })
	defer at.Unwatch(id)

	// Other account ignored.
	at.On([]byte(`{"type":"update/account_all_trades","channel":"account_all_trades:99","trades":{"1":[{"id":1}]}}`))
	if len(got) != 0 {
		t.Fatalf("other account must be ignored: %v", got)
	}
	// Matching account notifies with traded market IDs.
	at.On([]byte(`{"type":"update/account_all_trades","channel":"account_all_trades:42","trades":{"7":[{"id":2}]}}`))
	if len(got) != 1 || got[0] != 7 {
		t.Fatalf("expected market 7, got %v", got)
	}
	// Unwatch stops notifications.
	at.Unwatch(id)
	at.On([]byte(`{"type":"update/account_all_trades","channel":"account_all_trades:42","trades":{"7":[{"id":3}]}}`))
	if len(got) != 1 {
		t.Fatalf("unwatched listener still called: %v", got)
	}
}
