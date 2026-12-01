# Vista brand assets

[简体中文](./brand.zh-CN.md)

`web/src/brand/` contains the canonical Triad SVGs. The solid silhouette is shared across the light- and dark-background gradient marks; the small variants have their own 16 px geometry. `VistaMark.vue` selects the gradient for the active Vista theme. `favicon.svg` combines the small variants' palette with the browser's color preference. Both root READMEs link directly to the canonical light-background mark.

`loading.svg` is the one-shot startup asset, not a generic spinner. It runs the four shapes twice and settles on Triad after 4.48 seconds. It is displayed only during initial workspace synchronization and never delays readiness or error handling. Reduced motion uses a static mark.

Keep the approved SVGs and their shipping derivatives in Git. To regenerate the tray bitmap, run `rsvg-convert -w 64 -o desktop/vista-tray.png web/src/brand/small-light.svg` from the repository root. The tray uses one fixed full-color asset because the WebUI theme does not describe the host's tray background. Native app-window and package icon resources are independent of the tray bitmap.

Keep usage boards, GIF previews and exploration files outside the product repository. Do not use those files as build inputs.
