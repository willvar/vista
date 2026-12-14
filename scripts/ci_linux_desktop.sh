#!/bin/sh
# Run the native checks with an isolated KDE tray, Wayland compositor and XWayland.
set -eu
if [ "${1:-}" = --session ]; then
    shift
    cleanup() {
        for pid in "${panel:-}" "${trayhost:-}" "${wm:-}"; do
            if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || :; fi
        done
        wait
    }
    trap cleanup EXIT
    # KWin only exports the dynamically allocated X display to its children.
    # Use that display and authority rather than discovering a host X socket.
    cat > "$XDG_RUNTIME_DIR/record-x11" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n%s\n' "${DISPLAY:?}" "${XAUTHORITY:-}" > "$XDG_RUNTIME_DIR/x11-env.tmp"
mv "$XDG_RUNTIME_DIR/x11-env.tmp" "$XDG_RUNTIME_DIR/x11-env"
EOF
    chmod +x "$XDG_RUNTIME_DIR/record-x11"
    kwin_wayland --virtual --xwayland --socket "$WAYLAND_DISPLAY" --width 1024 --height 768 --no-lockscreen \
        "$XDG_RUNTIME_DIR/record-x11" >"$VISTA_DISPLAY_LOG/kwin.log" 2>&1 & wm=$!
    attempt=0
    until [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] && [ -f "$XDG_RUNTIME_DIR/x11-env" ]; do
        attempt=$((attempt + 1))
        if [ "$attempt" -ge 60 ] || ! kill -0 "$wm" 2>/dev/null; then
            cat "$VISTA_DISPLAY_LOG/kwin.log" >&2; exit 1
        fi
        sleep 0.25
    done
    { read -r xdisplay; read -r xauthority; } < "$XDG_RUNTIME_DIR/x11-env"
    if [ -z "$xauthority" ]; then
        xauthority="$XDG_RUNTIME_DIR/empty-xauthority"
        : > "$xauthority"
    fi
    if ! DISPLAY="$xdisplay" XAUTHORITY="$xauthority" timeout 10 xprop -root _NET_SUPPORTING_WM_CHECK >"$VISTA_DISPLAY_LOG/xwayland.log" 2>&1 ||
        ! grep -q 'window id #' "$VISTA_DISPLAY_LOG/xwayland.log"; then
        printf '%s\n' 'The private XWayland window manager did not become available.' >&2; exit 1
    fi
    dbus-update-activation-environment WAYLAND_DISPLAY XDG_RUNTIME_DIR XDG_SESSION_TYPE QT_QPA_PLATFORM
    if command -v kded6 >/dev/null; then
        kded6 >"$VISTA_DISPLAY_LOG/kded.log" 2>&1 &
    else
        # KDED5 autoloads the phase-one StatusNotifierWatcher only in a KDE 5 session.
        KDE_FULL_SESSION=true KDE_SESSION_VERSION=5 KDE_SESSION_UID="$(id -u)" \
            kded5 >"$VISTA_DISPLAY_LOG/kded.log" 2>&1 &
    fi
    trayhost=$!
    # Plasma 5 can abort its initial layout while ActivityManager is starting.
    # Retrying D-Bus activation here does not retry any application check.
    for attempt in 1 2; do
        if busctl --address="$DBUS_SESSION_BUS_ADDRESS" --timeout=20s call org.freedesktop.DBus /org/freedesktop/DBus \
            org.freedesktop.DBus StartServiceByName su org.kde.ActivityManager 0 >>"$VISTA_DISPLAY_LOG/activity.log" 2>&1; then
            break
        fi
        [ "$attempt" -lt 2 ] || exit 1
        printf '%s\n' 'Retrying ActivityManager startup on the private bus.' >>"$VISTA_DISPLAY_LOG/activity.log"
    done
    plasmashell --no-respawn >"$VISTA_DISPLAY_LOG/panel.log" 2>&1 & panel=$!
    attempt=0
    tray_added=0
    until busctl --address="$DBUS_SESSION_BUS_ADDRESS" --timeout=1s get-property org.kde.StatusNotifierWatcher /StatusNotifierWatcher \
        org.kde.StatusNotifierWatcher IsStatusNotifierHostRegistered 2>/dev/null | grep -q 'b true'; do
        attempt=$((attempt + 1))
        if [ "$attempt" -ge 120 ] || ! kill -0 "$panel" 2>/dev/null; then
            busctl --address="$DBUS_SESSION_BUS_ADDRESS" --timeout=1s list >"$VISTA_DISPLAY_LOG/services.log" 2>&1 || :
            printf "%s\n" "The private KDE tray host did not become available." >&2; exit 1
        fi
        # Minimal runner installations need not put a tray in the default
        # panel. Add the real Plasma tray to this private session if needed.
        if [ "$attempt" -ge 8 ] && [ "$tray_added" -eq 0 ]; then
            if busctl --address="$DBUS_SESSION_BUS_ADDRESS" --timeout=2s call org.kde.plasmashell /PlasmaShell \
                org.kde.PlasmaShell evaluateScript s 'var panel = new Panel; panel.addWidget("org.kde.plasma.systemtray");' \
                >>"$VISTA_DISPLAY_LOG/tray-setup.log" 2>&1; then
                tray_added=1
            fi
        fi
        sleep 0.25
    done
    printf '%s\n' 'Isolated KDE Wayland compositor, XWayland and StatusNotifierItem host ready.'
    : > "$VISTA_DISPLAY_LOG/application-started"
    # Only the X11 test gets the X display; keep the Wayland tests and tray environment as before.
    VISTA_TEST_X11_DISPLAY="$xdisplay" VISTA_TEST_X11_XAUTHORITY="$xauthority" python3 -u scripts/ci_native.py "$@"
    exit
fi

umask 077
mkdir -p .vista/ci
sandbox=$(mktemp -d "$PWD/.vista/ci/linux-desktop.XXXXXXXX")
# Keep the Wayland socket path short even in a long worktree path.
runtime=$(mktemp -d /tmp/vista-wl.XXXXXXXX)
trap 'rm -rf -- "$sandbox" "$runtime"' EXIT
mkdir -p "$sandbox/config" "$sandbox/data" "$sandbox/cache" "$sandbox/state"
unset DBUS_SESSION_BUS_ADDRESS DISPLAY XAUTHORITY WAYLAND_SOCKET SESSION_MANAGER KDE_FULL_SESSION
export VISTA_DISPLAY_LOG="$sandbox" XDG_RUNTIME_DIR="$runtime" WAYLAND_DISPLAY=vista-test
export XDG_CONFIG_HOME="$sandbox/config" XDG_DATA_HOME="$sandbox/data" XDG_CACHE_HOME="$sandbox/cache" XDG_STATE_HOME="$sandbox/state"
# Keep application display state isolated but reuse the configured Go cache.
export GOCACHE="$(GOWORK=off go env GOCACHE)"
export QT_QPA_PLATFORM=wayland GDK_BACKEND=wayland XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE LIBGL_ALWAYS_SOFTWARE=1
# Start the shell and its tray watcher only on the private bus.
# The private session can start D-Bus services with inherited descriptors.
# Never let a fixture daemon keep the runner output pipe open.
dbus-run-session -- sh "$0" --session "$@" >"$sandbox/session.log" 2>"$sandbox/bus.log" || {
    # Preserve private-session diagnostics before the EXIT trap removes them.
    mkdir -p .vista/ci/linux-display-logs
    for log in "$sandbox/"*.log "$sandbox/application-started"; do
        [ -f "$log" ] || continue
        cp "$log" .vista/ci/linux-display-logs/
        printf '\n--- %s ---\n' "${log##*/}" >&2
        tail -n 60 "$log" >&2
    done
    exit 1
}
cat "$sandbox/session.log"
