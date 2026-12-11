# Vista 品牌素材

[English](./brand.md)

`web/src/brand/` 保存 Triad 的权威 SVG 原件。深浅底渐变主标共用实心轮廓，小尺寸版本使用专门的 16 px 轮廓。`VistaMark.vue` 根据 Vista 界面主题选择渐变。`favicon.svg` 使用小尺寸配色并跟随浏览器外观偏好。仓库根目录的中英文 README 直接引用浅底主标原件。

`loading.svg` 是仅播放一次的首次加载动效，不是通用转圈。前四个形状走两轮，4.48 秒后停在 Triad。初始 HTML 即可在脚本和翻译加载前显示动效，不阻塞工作区就绪或错误提示。启用减少动态效果时使用静态标记。`activity.svg` 复用其中一轮形变，放慢到每轮 3.36 秒，用于侧栏和原生标题栏。服务上只要有活跃会话（包括其他工作区），标志就循环播放；减少动态效果时仍用静态标志。 WebUI 会提前发现活动动效资源，并在图像加载期间保留当前主题的静态标志。

定稿 SVG 和产品实际使用的派生资源纳入 Git。启动器和原生窗口使用透明背景的主标（`rsvg-convert -w 64 -o desktop/vista.png web/src/brand/mark-light.svg`）。分别用 `small-light.svg` 和 `small-dark.svg` 导出 64 px 的 `desktop/vista-tray.png` 和 `desktop/vista-tray-dark.png`，两款都保留 16 px 专用轮廓和 B 渐变。Windows 跟随任务栏模式，Linux 和 macOS 使用系统报告的桌面外观，未知时使用浅底款。网页主题不控制托盘图标。

场景总图、GIF 演示和探索稿留在产品仓库之外，不作为构建输入。
