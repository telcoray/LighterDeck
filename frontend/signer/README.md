# Lighter signer (WebAssembly)

`lighter-signer.wasm.gz` is Lighter's official transaction signer, built unchanged from
[elliottech/lighter-go](https://github.com/elliottech/lighter-go) (Apache License 2.0), package `./wasm/`.
It exposes the same functions as the signer library the Python SDK uses (`SignCreateOrder`,
`SignCancelOrder`, `SignModifyOrder`, `SignUpdateLeverage`, `CreateAuthToken`, …), so orders signed in
the browser are the same transactions the server would sign.

`wasm_exec.js` is the loader that ships with Go (BSD-style licence, Copyright The Go Authors).

Licences: `LICENSE-lighter-go` (Apache License 2.0) and `LICENSE-go` (Go's BSD-style licence).

LighterDeck loads both only when an API key is connected in the browser (`live.js`); the key never
leaves the browser.

## Build

- source: lighter-go `v1.0.16` (the last release with `./wasm/`; `v1.0.17` signs the same way, and its change to the key check isn't used here)
- Go 1.27.4, then gzip -9 -n

```
CGO_ENABLED=0 GOOS=js GOARCH=wasm go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w" -o lighter-signer.wasm ./wasm/
gzip -9 -n lighter-signer.wasm
```

- sha256 of `lighter-signer.wasm`: `eab3efa8d9dc820aa469075ce4a128faf0dbc1e44bbf5c3a6481576d3cb7da3e`
- `wasm_exec.js` from the same Go release (`$GOROOT/lib/wasm/wasm_exec.js`)
