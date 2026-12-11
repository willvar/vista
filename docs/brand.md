# Vista brand assets

[简体中文](./brand.zh-CN.md)

`web/src/brand/` contains the canonical Triad SVGs. The solid silhouette is shared across the light- and dark-background gradient marks; the small variants have their own 16 px geometry. `VistaMark.vue` selects the gradient for the active Vista theme. `favicon.svg` combines the small variants' palette with the browser's color preference. Both root READMEs link directly to the canonical light-background mark.

`loading.svg` is the one-shot startup asset, not a generic spinner. It runs the four shapes twice and settles on Triad after 4.48 seconds. The initial HTML can display it before scripts and translations load; it never delays workspace readiness or error handling. Reduced motion uses a static mark. `activity.svg` reuses one shape cycle from that asset, slowed to 3.36 seconds per loop, for the sidebar and native titlebar. It loops while any conversation on the service is active, including work in another workspace. The WebUI discovers the activity image early and keeps the themed static mark visible until the image loads.

Keep the approved SVGs and their shipping derivatives in Git. The launcher and native window use the transparent primary mark (`rsvg-convert -w 64 -o desktop/vista.png web/src/brand/mark-light.svg`). Regenerate `desktop/vista-tray.png` and `desktop/vista-tray-dark.png` at 64 px from `small-light.svg` and `small-dark.svg`, respectively. Both tray images preserve the 16 px silhouette and B gradient. Windows follows the taskbar theme; Linux and macOS use the desktop appearance reported by the host, with the light-background asset as the fallback. The WebUI theme does not control the tray.

Keep usage boards, GIF previews and exploration files outside the product repository. Do not use those files as build inputs.
