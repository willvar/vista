# Vista brand assets

[简体中文](./brand.zh-CN.md)

`web/src/brand/` contains the canonical Triad SVGs. The solid silhouette is shared across the light- and dark-background gradient marks; the small variants have their own 16 px geometry. `VistaMark.vue` selects the gradient for the active Vista theme. `favicon.svg` combines the small variants' palette with the browser's color preference. Both root READMEs link directly to the canonical light-background mark.

`loading.svg` is the one-shot startup asset, not a generic spinner. It runs the four shapes twice and settles on Triad after 4.48 seconds. The initial HTML can display it before scripts and translations load; it never delays workspace readiness or error handling. Reduced motion uses a static mark. `activity.svg` reuses one shape cycle from that asset, slowed to 3.36 seconds per loop, for the sidebar and native titlebar. It loops while any conversation on the service is active, including work in another workspace. The WebUI discovers the activity image early and keeps the themed static mark visible until the image loads.

Keep the approved SVGs and their shipping derivatives in Git. Run `python3 scripts/render_icons.py` with `rsvg-convert` installed to regenerate the desktop and iOS PNGs. Native windows use the original transparent mark (`desktop/vista-mark.png`). The desktop launcher (`desktop/vista.png`) and tray use the welcome mark at 34:52 on a circular background with a thin border. Android applies the same ratio to the adaptive icon’s 72 dp visible area. Both mobile platforms supply the mask, so the background extends to the edges.

The Windows, Linux, and macOS tray icons follow the Vista desktop app’s appearance setting.
Light and Dark apply immediately and are remembered when the app next starts in the tray.
With System selected, Vista uses the system’s application appearance, not the Windows taskbar mode, and falls back to the light asset when no preference is available.
Changing appearance in a separate browser does not affect the tray.

Keep usage boards, GIF previews and exploration files outside the product repository. Do not use those files as build inputs.
