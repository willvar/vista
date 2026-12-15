#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -s) == Darwin ]] || { echo 'A macOS host with Xcode is required.' >&2; exit 1; }
export GOWORK=off
version=${1:-dev}
sdk=${IOS_SDK:-iphonesimulator}
min=17.4
case "$sdk" in
  iphonesimulator)
    platform=iPhoneSimulator
    arch=$(uname -m)
    target=$arch-apple-ios${min}-simulator ;;
  iphoneos) platform=iPhoneOS; arch=arm64; target=arm64-apple-ios${min} ;;
  *) echo 'IOS_SDK must be iphonesimulator or iphoneos.' >&2; exit 2 ;;
esac
goarch=$arch
[[ "$arch" != x86_64 ]] || goarch=amd64
[[ "$goarch" == arm64 || "$goarch" == amd64 ]] || { echo "Unsupported simulator architecture: $arch" >&2; exit 2; }
python3 -c 'import sys; from scripts.mobile_package import mobile_version; mobile_version(sys.argv[1])' "$version"
[[ -f internal/server/assets/index.html && -s licenses/NOTICE ]]
output="$PWD/.vista/ios/$sdk"
mkdir -p "$output"
work=$(mktemp -d "$output/build.XXXXXXXX")
scroll_assets=
cleanup() {
    if [[ -n "$scroll_assets" ]]; then rm -rf -- "$scroll_assets"; fi
    rm -rf -- "$work"
}
trap cleanup EXIT
sdk_path=$(xcrun --sdk "$sdk" --show-sdk-path)
clang=$(xcrun --sdk "$sdk" -f clang)
flags="-isysroot $sdk_path -target $target"
app="$work/Vista.app"
mkdir "$app"
extras=()
if [[ ${IOS_SMOKE:-0} == 1 ]]; then
    [[ "$sdk" == iphonesimulator ]]
    cp ios/smoke.js "$app/smoke.js"
    # A prebuilt WebUI does not include the SDK needed by the simulator controls.
    npm --prefix web run build:sdk
    # CI serves the existing Vue controls over the app's authenticated origin.
    # These assets are not part of the normal WebUI or device build.
    asset_target="$PWD/internal/server/assets/assets/ios-scroll-ci"
    [[ ! -e "$asset_target" ]]
    node --input-type=module - "$work/scroll-controls" <<'JS'
import { buildControls } from './web/scripts/build-controls.ts'
await buildControls(process.argv[2], '/assets/ios-scroll-ci/')
JS
    mv "$work/scroll-controls" "$asset_target"
    scroll_assets="$asset_target"
    extras=(-DVISTA_IOS_SMOKE)
fi
env GOOS=ios GOARCH="$goarch" CGO_ENABLED=1 CC="$clang" CGO_CFLAGS="$flags" CGO_LDFLAGS="$flags" \
  go build -mod=readonly -buildmode=c-archive -trimpath -tags=production \
    -ldflags="-X vista/internal/buildinfo.Version=$version" -o "$work/vista.a" ./ios

"$clang" -isysroot "$sdk_path" -target "$target" -fobjc-arc -I"$work" ${extras[@]+"${extras[@]}"} \
  -framework UIKit -framework WebKit -framework Foundation -framework Security -framework CoreFoundation -framework CoreGraphics -lresolv \
  -o "$app/Vista" ios/native/main.m -Wl,-force_load,"$work/vista.a"
[[ $(xcrun lipo -archs "$app/Vista") == "$arch" ]]

python3 - "$app/Info.plist" "$platform" "$min" "$version" <<'PY'
import plistlib, sys
from scripts.mobile_package import APP_ID, mobile_version
path, platform, minimum, tag = sys.argv[1:]
version, _, build = mobile_version(tag)
bundle = APP_ID
with open(path, 'wb') as output:
    plistlib.dump({
        'CFBundleIdentifier': bundle, 'CFBundleExecutable': 'Vista', 'CFBundleName': 'Vista',
        'CFBundleDisplayName': 'Vista', 'CFBundlePackageType': 'APPL', 'CFBundleVersion': build,
        'CFBundleShortVersionString': version, 'CFBundleSupportedPlatforms': [platform],
        'MinimumOSVersion': minimum, 'LSRequiresIPhoneOS': True, 'UIDeviceFamily': [1, 2],
        'UILaunchScreen': {},
        'UIApplicationSceneManifest': {'UIApplicationSupportsMultipleScenes': False,
                                      'UISceneConfigurations': {'UIWindowSceneSessionRoleApplication': [
                                          {'UISceneConfigurationName': 'Vista', 'UISceneDelegateClassName': 'VistaScene'}]}},
        'UISupportedInterfaceOrientations': ['UIInterfaceOrientationPortrait', 'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'],
        'UISupportedInterfaceOrientations~ipad': ['UIInterfaceOrientationPortrait', 'UIInterfaceOrientationPortraitUpsideDown', 'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'],
        'NSLocalNetworkUsageDescription': 'Vista needs to connect to model or storage services you configure on your local network.',
        'NSAppTransportSecurity': {'NSAllowsLocalNetworking': True},
    }, output)
PY
python3 ios/app_icon.py "$app"
cp LICENSE "$app/LICENSE"
cp licenses/NOTICE "$app/THIRD_PARTY_NOTICES"
if [[ "$sdk" == iphonesimulator ]]; then
    codesign --force --sign - "$app"
    codesign --verify --strict "$app"
else
    # Apple Silicon linkers can add an ad hoc signature even to a device executable.
    if codesign -d "$app/Vista" 2>/dev/null; then codesign --remove-signature "$app/Vista"; fi
    archive="vista_${version}_ios_arm64.ipa"
    python3 scripts/mobile_package.py ipa "$version" "$app" "$work/$archive"
    mv "$work/$archive" "$output/$archive"
    (cd "$output" && shasum -a 256 "$archive")
fi
# Replace only the generated bundle after the new one is complete.
rm -rf -- "$output/Vista.app"
mv "$app" "$output/Vista.app"
printf '%s\n' "$output/Vista.app"
