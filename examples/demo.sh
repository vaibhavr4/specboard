#!/usr/bin/env bash
# Draws a small two-level design on board "demo" and presents it. Needs a running daemon (or auto-starts one).
# Usage: examples/demo.sh [board]
set -euo pipefail
B="${1:-demo}"
SB="${SPECBOARD_BIN:-node $(dirname "$0")/../dist/cli/index.js}"
call() { $SB call "$1" --board "$B" --args "$2"; }

call board_open '{"title":"Checkout redesign"}' >/dev/null
call board_draw '{"ops":[
  {"op":"section","id":"hld","title":"High level"},
  {"op":"node","id":"web","label":"Web app","kind":"actor","section":"hld"},
  {"op":"node","id":"api","label":"Checkout API","kind":"service","section":"hld"},
  {"op":"node","id":"pay","label":"Payment provider","kind":"external","section":"hld"},
  {"op":"node","id":"db","label":"Orders DB","kind":"store","section":"hld"},
  {"op":"edge","from":"web","to":"api","label":"HTTPS"},
  {"op":"edge","from":"api","to":"pay","label":"charge"},
  {"op":"edge","from":"api","to":"db"}
]}' >/dev/null
call board_draw '{"ops":[
  {"op":"section","id":"lld","title":"Low level: charge flow","parent":"hld"},
  {"op":"node","id":"validate","label":"Validate cart","section":"lld"},
  {"op":"node","id":"idem","label":"Idempotency key check","section":"lld","kind":"store"},
  {"op":"node","id":"charge","label":"Create charge","section":"lld","kind":"service"},
  {"op":"node","id":"queue","label":"Order events","section":"lld","kind":"queue"},
  {"op":"edge","from":"validate","to":"idem"},
  {"op":"edge","from":"idem","to":"charge"},
  {"op":"edge","from":"charge","to":"queue","label":"order.paid"}
]}' >/dev/null
call board_present '{"steps":[
  {"id":"s1","section":"hld","show":["web","api"],"say":"Here is the shape of the change. The web app talks to a single checkout API."},
  {"id":"s2","show":["pay","db"],"say":"The API owns two dependencies: an external payment provider and the orders database. Payments are the risky part, so that is where I will zoom in.","cues":[{"cue":"pulse","target":"pay","at":"payment provider"}]},
  {"id":"s3","section":"lld","show":["lld"],"say":"Inside the charge flow, we validate the cart, check an idempotency key, create the charge, and publish an order event. The idempotency check means a retried request can never double charge.","cues":[{"cue":"point","target":"idem","at":"idempotency key"}]}
]}' >/dev/null
echo "Board '$B' is ready. Open it with:  $SB open $B"
