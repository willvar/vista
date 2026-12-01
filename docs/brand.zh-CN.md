# Vista 品牌素材

[English](./brand.md)

`web/src/brand/` 保存 Triad 的权威 SVG 原件。深浅底渐变主标共用实心轮廓，小尺寸版本使用专门的 16 px 轮廓。`VistaMark.vue` 根据 Vista 界面主题选择渐变。`favicon.svg` 使用小尺寸配色并跟随浏览器外观偏好。仓库根目录的中英文 README 直接引用浅底主标原件。

`loading.svg` 是仅播放一次的首次加载动效，不是通用转圈。前四个形状走两轮，4.48 秒后停在 Triad。动效只在工作区首次同步期间显示，不阻塞工作区就绪或错误提示。启用减少动态效果时使用静态标记。

定稿 SVG 和产品实际使用的派生资源纳入 Git。重新导出托盘位图时，在仓库根目录运行 `rsvg-convert -w 64 -o desktop/vista-tray.png web/src/brand/small-light.svg`。托盘使用一份固定的彩色素材，不根据网页主题推断系统面板底色。原生窗口和安装包图标与托盘位图独立。

场景总图、GIF 演示和探索稿留在产品仓库之外，不作为构建输入。
