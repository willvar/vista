#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
app="$PWD/.vista/ios/iphonesimulator/Vista.app"
bundle=io.github.willvar.vista
[[ -f "$app/smoke.js" ]] || { echo 'Run make ios-app IOS_SMOKE=1 first.' >&2; exit 1; }
work=$(mktemp -d "$PWD/.vista/ios/smoke.XXXXXXXX")
device=
cleanup() {
    if [[ -n "$device" ]]; then
        xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
        xcrun simctl delete "$device" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$work"
}
trap cleanup EXIT
runtime=$(xcrun simctl list runtimes -j | python3 -c 'import json,sys; r=[x for x in json.load(sys.stdin)["runtimes"] if x["isAvailable"] and ".iOS-" in x["identifier"]]; print(max(r,key=lambda x:tuple(map(int,x["version"].split("."))))["identifier"])')
device=$(xcrun simctl create 'Vista iOS validation' com.apple.CoreSimulator.SimDeviceType.iPhone-16 "$runtime")
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
xcrun simctl install "$device" "$app"
wait_for_receipt() {
    local expected=$1 deadline=$((SECONDS + 75))
    while (( SECONDS < deadline )); do
        if grep -qFx "VISTA_IOS_SMOKE $expected" "$work/$phase.out" 2>/dev/null; then return; fi
        if grep -q '^VISTA_IOS_SMOKE FAIL ' "$work/$phase.out" 2>/dev/null; then break; fi
        sleep .3
    done
    printf 'Missing simulator receipt: %s\n' "$expected" >&2
    tail -20 "$work/$phase.out" "$work/$phase.err" >&2
    exit 1
}
for phase in created restored; do
    xcrun simctl launch --stdout="$work/$phase.out" --stderr="$work/$phase.err" "$device" "$bundle"
    wait_for_receipt "READY $phase"
    xcrun simctl launch "$device" com.apple.Preferences
    wait_for_receipt BACKGROUND
    xcrun simctl launch "$device" "$bundle"
    wait_for_receipt "PASS $phase"
    printf 'PASS %s: WKWebView, authenticated HTTP/SSE, SQLite, in-process Worker, foreground recovery.\n' "$phase"
    xcrun simctl terminate "$device" "$bundle"
done

# Reuse the installed CI build on the same device; XCUITest drives real
# simulator touch input on the native WKWebView, not DOM scroll commands.
xcodebuild test -project ios/scroll-tests/VistaScrollTests.xcodeproj -scheme VistaScrollTests \
    -destination "id=$device" -derivedDataPath "$work/DerivedData" -resultBundlePath "$work/Scroll.xcresult" \
    -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO || {
    xcrun xcresulttool get test-results tests --path "$work/Scroll.xcresult" || true
    exit 1
}
