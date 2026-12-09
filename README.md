# WCH WebISP by D4U

在浏览器里通过 WebUSB 烧录 WCH（沁恒）芯片，无需安装任何软件。USB ISP 协议移植自 [ch32-rs/wchisp](https://github.com/ch32-rs/wchisp)。

## 功能

- 连接 ISP 模式下的 WCH 芯片，显示型号、Flash 容量、UID、BTVER、读保护状态
- 固件支持 `.bin` / `.hex` / `.elf`，流程为擦除、写入、校验、复位，校验和复位可单独关闭
- 连接成功后自动烧录（可取消，设置会保存在浏览器本地）
- 解除读保护、读取 / 恢复默认配置寄存器、启用 / 禁用调试接口
- 导出 / 擦除 Data EEPROM
- 页面内置进入 ISP 模式的图示引导和支持的芯片列表

## 环境要求

| 项目 | 要求 |
|---|---|
| 浏览器 | Chrome / Edge 等支持 WebUSB 的 Chromium 内核浏览器（Safari、Firefox 不支持） |
| 访问方式 | HTTPS 或 `localhost` |
| Windows | 需用 [Zadig](https://zadig.akeo.ie) 把设备驱动换成 WinUSB（WCH 官方 CH375 驱动会占用设备） |
| Linux | 需配置 udev 规则（见下） |
| macOS | 无需驱动 |

Linux udev 规则（`/etc/udev/rules.d/50-wchisp.rules`）：

```
SUBSYSTEM=="usb", ATTRS{idVendor}=="4348", ATTRS{idProduct}=="55e0", MODE="0666"
SUBSYSTEM=="usb", ATTRS{idVendor}=="1a86", ATTRS{idProduct}=="55e0", MODE="0666"
```

## 使用

```bash
npm install
npm run dev       # 开发，访问 http://localhost:5173
npm run build     # 构建到 dist/（相对路径，可部署到任意子目录）
npm run preview   # 预览构建结果
npm run devices   # 从 wchisp 仓库重新生成 src/devices.json
npm run deploy    # 构建并发布到 GitHub Pages（web 分支）
```

## 部署到 GitHub Pages

`npm run deploy` 会自动完成：构建 → 校验 Pages 兼容性 → 提交并推送到 `web` 分支 → 启用 Pages → 校验线上站点。

线上地址：<https://d4u-doforyou.github.io/WCH-WebISP/>

分支 `web` 采用**站点根目录发布**（Settings → Pages → Source → `web` 分支 / `/`），因此：

- `dist/` 内容直接放在分支根目录，`LICENSE` 保留在分支根目录
- 写入 `.nojekyll`，避免 Jekyll 处理时忽略 `_` 开头的文件
- 生成 `404.html` 作为站点未命中时的兜底页
- Vite 的 `base: "./"` 保证资源用相对路径引用，在 `/WCH-WebISP/` 子目录下同样正常加载

### 凭据

脚本按以下顺序获取 GitHub 凭据：

1. 环境变量 `GITHUB_TOKEN` / `GH_TOKEN`（需 `repo` 权限）
2. git 凭据助手（如 macOS 的 `osxkeychain`）
3. 已配置的 SSH 密钥

token 只用于 API 调用和 HTTPS 推送，不会写入远端 URL、提交信息或产物中。

### 常用选项

```bash
npm run deploy -- --dry-run        # 只构建与校验，不推送、不改 Pages 配置
npm run deploy -- --skip-build     # 跳过构建，使用现有 dist/
npm run deploy -- --no-404         # 不生成 404.html
npm run deploy -- --no-pages-api   # 只推代码，Pages 配置手动设置
npm run deploy -- --message "..."  # 自定义提交信息
npm run deploy -- --docs-dir docs  # 发布到分支的 docs/ 子目录
```

烧录步骤：

1. 让芯片进入 ISP 模式（见下）
2. 点击「连接设备」，选择 `4348:55e0` 或 `1a86:55e0` 设备
3. 选择固件文件（可拖入）
4. 点击「擦除并烧录」，或开启「连接成功后自动烧录」

## 进入 ISP 模式

**方式 A：BOOT 引脚**

1. 断开 USB，将 `BOOT` 引脚与高电平（VCC / 3V3）短接，或按住板上的 BOOT 按键
2. 保持短接，插入 USB 上电
3. 上电后松开 BOOT

**方式 B：烧录线（D+ 上拉）**

在 USB 线上从 D+ 经 10KΩ 电阻上拉到 VCC，插入电脑上电后芯片进入 ISP 模式。具体以芯片手册为准。

## 支持的芯片

芯片库取自 wchisp，覆盖以下系列（部分型号未经实测）：

CH32V103 / CH32V20x / CH32V30x / CH32V317 / CH32F103 / CH32F20x / CH32X03x / CH32L103 / CH32H417 / CH643 / CH54x / CH55x / CH56x / CH57x / CH58x / CH59x

注意：**CH32V00x 没有 USB ISP**，只能通过串口烧录，本工具暂不支持。

## 项目结构

```
index.html            页面
src/main.js           界面逻辑
src/wchisp.js         WebUSB 传输与 ISP 协议
src/firmware.js       bin / hex / elf 解析
src/devices.json      芯片库（由脚本生成）
src/style.css         样式
scripts/build-devices.mjs   从 wchisp 的 YAML 生成芯片库
scripts/deploy-pages.mjs    构建并发布到 GitHub Pages（web 分支）
```

## 协议简述

设备 VID:PID 为 `4348:55e0` / `1a86:55e0`，使用配置 1、接口 0，通过 bulk 端点 `0x02`（OUT）/ `0x82`（IN）收发 64 字节包，没有 control transfer。命令包格式为 `[cmd][len_lo][len_hi][payload]`，应答格式为 `[cmd][status][len_lo][len_hi][payload]`。写入和校验数据使用由芯片 UID 校验和与 chip id 生成的 8 字节 XOR 密钥加密，每包 56 字节。

## 许可证与致谢

协议实现和芯片库来自 [ch32-rs/wchisp](https://github.com/ch32-rs/wchisp)（GPL-2.0），本项目同样遵循 GPL-2.0。
