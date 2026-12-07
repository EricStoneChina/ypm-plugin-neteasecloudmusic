# 第三方代码与许可声明

本项目是在以下 MIT 许可的开源项目基础上改编、整合而来。根据 MIT 许可要求，此处保留原项目的版权声明与许可文本。

## aliuxq/ypm-plugin-netease

播放器插件代码和翻译源自上游 v1.3.0，提交 `997adb1de34f5e164897be46189c7326e1e485bf`。本仓库在此基础上更改了插件清单、登录和会话处理，并添加离线测试。上游版权和 MIT 许可见 [LICENSE](LICENSE)。[固定源码](https://github.com/aliuxq/ypm-plugin-netease/tree/997adb1de34f5e164897be46189c7326e1e485bf)

## 后续功能的协议参考

心动模式参考 [youradoptyd/ypm-plugin-netease v1.4.0](https://github.com/youradoptyd/ypm-plugin-netease/blob/fc4aba8e1eb5139987c8460d2c153f98aa143c71/index.js#L1012-L1081) 中的请求与响应格式。逐字歌词与歌单排序请求参考 [NeteaseCloudMusicApiEnhanced v4.42.0](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/tree/v4.42.0/module) 的接口定义。云盘内嵌歌词回退参考 [lymzzyh 的云盘歌词变更](https://github.com/lymzzyh/ypm-plugin-netease/pull/8/files) 使用的服务端接口。播客目录、节目模型和网页授权流程参考 [hubandad/mygo-music-netease v1.0.0](https://github.com/hubandad/mygo-music-netease/tree/v1.0.0) 的行为与公开接口。这些功能由本项目实现。

## 1. lymzzyh/ypm-plugin-netease

- 仓库：https://github.com/lymzzyh/ypm-plugin-netease
- 许可：MIT License
- 沿用部分：整体文件架构（client.js / models.js / i18n.js / index.js 拆分）、数据转换（models.js）、翻译封装（i18n.js）、会话与请求逻辑（client.js）、歌曲右键菜单（trackMenu / menuAction）

MIT License

Copyright (c) 2026 lymzzyh

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## 2. limnea/ypm-plugin-netease

- 仓库：https://github.com/limnea/ypm-plugin-netease
- 许可：MIT License
- 沿用部分：插件钩子函数实现（index.js 的 account / home / search / playlist 等）、测试脚本（test/harness.mjs）

MIT License

Copyright (c) 2026 ypm-plugin-netease contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
