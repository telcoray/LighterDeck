// Runs inside tv-news.html, a sandboxed frame with no access to the Trade page: TradingView's news timeline for
// one symbol (or a whole market when the symbol has no TradingView match). The page passes the settings in ?c=.
(function () {
  var cfg = {};
  try { cfg = JSON.parse(new URLSearchParams(location.search).get("c") || "{}"); } catch (e) {}
  var conf = {
    displayMode: cfg.mode || "regular", isTransparent: true, width: "100%", height: "100%",
    colorTheme: cfg.theme === "light" ? "light" : "dark", locale: cfg.locale || "en",
  };
  if (cfg.symbol) { conf.feedMode = "symbol"; conf.symbol = cfg.symbol; }
  else { conf.feedMode = "market"; conf.market = cfg.market || "crypto"; }
  var s = document.createElement("script");
  s.src = "https://s3.tradingview.com/external-embedding/embed-widget-timeline.js";
  s.async = true;
  s.text = JSON.stringify(conf);
  document.querySelector(".tradingview-widget-container").appendChild(s);
})();
