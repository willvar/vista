#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
app="$PWD/.vista/ios/iphonesimulator/Vista.app"
bundle=cn.willvar.vista
[[ -f "$app/smoke.js" ]] || { echo 'Run make ios-app IOS_SMOKE=1 first.' >&2; exit 1; }
work=$(mktemp -d "$PWD/.vista/ios/smoke.XXXXXXXX")
device=
frame_helper=
cleanup() {
    if [[ -n "$frame_helper" ]]; then
        kill "$frame_helper" 2>/dev/null || true
        wait "$frame_helper" 2>/dev/null || true
    fi
    if [[ -n "$device" ]]; then
        xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
        xcrun simctl delete "$device" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$work"
}
trap cleanup EXIT
runtime=${IOS_TEST_RUNTIME:-}
if [[ -z "$runtime" ]]; then
    runtime=$(xcrun simctl list runtimes -j | python3 -c 'import json,sys; r=[x for x in json.load(sys.stdin)["runtimes"] if x["isAvailable"] and ".iOS-" in x["identifier"]]; print(max(r,key=lambda x:tuple(map(int,x["version"].split("."))))["identifier"])')
fi
device=$(xcrun simctl create 'Vista iOS validation' com.apple.CoreSimulator.SimDeviceType.iPhone-16e "$runtime")
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
if [[ ${GITHUB_ACTIONS:-} == true || ${IOS_SMOKE_ATTACH_SIMULATOR:-} == 1 ]]; then
    # Attach the runner's Simulator UI before XCTest requests its accessibility session.
    open -a "${DEVELOPER_DIR:-$(xcode-select -p)}/Applications/Simulator.app" --args -CurrentDeviceUDID "$device"
fi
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

# Fixed stage names only; retain no simulator images, URLs or credentials.
report_download_trace() {
    grep -E '^(VISTA_PICKER_STAGE cn\.willvar\.vista\.test\.(download-(touch|bridge|accepted|finished|failed)|files-(presented|cancelled|picked))|VISTA_IOS_INPUT native-(begin|end|cancel) (webview|other|unknown)|VISTA_IOS_SMOKE INPUT dom-(ready (link|other) presented=(true|false)|(pointerdown|touchstart|touchend|click) (link|other)))$' "$work/download.out" || true
}

# Compile the tests once. Launch each selected fixture through the same
# CoreSimulator path as the cold-start checks; XCTest attaches only after the
# correct native page reports it is ready, then drives genuine touch input.
xcode_args=(-project ios/scroll-tests/VistaScrollTests.xcodeproj -scheme VistaScrollTests
    -destination "id=$device" -derivedDataPath "$work/DerivedData" -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO)
xcodebuild build-for-testing "${xcode_args[@]}"
for phase in scroll download; do
    case "$phase" in
        scroll) name=testNativeMomentumAndLatestJump; flag=VISTA_IOS_SCROLL_TEST ;;
        download) name=testOriginalDownloadCanBeRetriedAfterCancellingFiles; flag=VISTA_IOS_DOWNLOAD_TEST ;;
    esac
    env "SIMCTL_CHILD_${flag}=1" xcrun simctl launch --terminate-running-process --stdout="$work/$phase.out" --stderr="$work/$phase.err" "$device" "$bundle"
    wait_for_receipt "READY $phase"
    if [[ $phase == download ]]; then
        python3 -B ios/simulator_frames.py "$device" "$work/DerivedData" &
        frame_helper=$!
    fi
    TEST_RUNNER_VISTA_UI_PRELAUNCHED="$phase" xcodebuild test-without-building "${xcode_args[@]}" \
        "-only-testing:VistaScrollTests/ScrollTests/$name" -resultBundlePath "$work/$phase.xcresult" | tee "$work/$phase-tests.log" || {
        if [[ $phase == download ]]; then report_download_trace >&2; fi
        xcrun xcresulttool get test-results tests --path "$work/$phase.xcresult" || true
        exit 1
    }
    grep -Fq "VISTA_UI_ATTACHED $phase" "$work/$phase-tests.log" &&
        grep -Fq "Test Case '-[VistaScrollTests.ScrollTests $name]' passed" "$work/$phase-tests.log" || {
        printf 'Required simulator scenario did not run against its prepared fixture: %s\n' "$name" >&2
        exit 1
    }
    if [[ $phase == download ]]; then report_download_trace; fi
done
