# luci-app-wisp-multi

OpenWrt 25.12（apk 包管理、LuCI 客户端 JS）上的**无线万能中继（WISP）多接入点自动切换**插件。

给每个上游 WiFi 手工填一个 **权重 0–99**，插件按权重决定连哪个：

- 连**权重最高**的可接入点；
- 权重最高的那台不可连时，自动退到**可连列表里权重最高的**；
- 默认每 **10 分钟**扫描一次，发现权重更高的接入点就切过去；
- 权重相同时，选信号强的；权重相同且已连着，就不折腾。

适用于 `Quens/openwrt-ipq50xx-QSDK-NSS`（IPQ50xx + ath11k + NSS）这类把 5G 射频当 STA 上联的机器；只要 LuCI 是 25.x（JS 页面）、系统有 `ubus call iwinfo scan`，都能用。

## 决策逻辑

```
候选 = 启用的接入点 ∩ 本次扫描到 ∩ 信号 ≥ min_rssi ∩ 频段匹配
排序 = 权重降序 → 信号降序
```

| 当前情况 | 动作 |
|---|---|
| 没连上 | 连候选第一名 |
| 已连候选第一名 | 保持 |
| 当前接入点掉线（信号低于 `min_rssi`，或从扫描结果消失超过 `lost_timeout` 秒） | 切到候选第一名 |
| 候选第一名权重 > 当前权重 | 切过去（`min_dwell` 冷却内不切） |
| 权重相同 | 保持，不因信号抖动来回跳 |
| `auto_switch` 关闭 | 只报告，不自动切 |

扫描默认只在**上联射频**上做；页面「扫描频段」可以改成 2.4 GHz / 5 GHz / 全部，上联在 5G 时也能扫到 2.4G 的 AP。借别的频段接口扫描时，那边的 WiFi 会闪断一两秒。

加入非上联频段的接入点后，切过去时插件会自动把 `mode=sta` 那个 wifi-iface 的 `device` 挪到对应 radio（`wisp_apply` 里按 profile 的 `band` 判断）。

掉线检测走两条路：一是 `iw link` 里的信号低于门限，二是当前 SSID 从扫描结果里消失并持续 `lost_timeout` 秒。两者任一成立即判死，所以上游路由器**直接断电**（SSID 消失）也能在几十秒内切走。

扫描间隔默认 600 秒（10 分钟）。断线状态下用 `retry_interval`（默认 15 秒）快速重试，不会傻等 10 分钟。

## 隐藏 SSID / 跨频段

隐藏 SSID 的 AP 不会出现在扫描结果里，所以：

- 在接入点弹窗里勾上「隐藏 SSID」，该接入点不再依赖扫描，直接按权重进候选；能不能用由连接结果判断（45 秒连不上就冷却 180 秒、退到下一个）。
- 标了隐藏的接入点如果正在用，不再因为"扫描里看不到"被当成掉线切走。
- 接入点指定了频段（2.4G/5G）且权重高于当前连接时，扫描会临时借用那个频段的接口扫一次（该频段 AP 会闪断一两秒）；没指定频段（自动）的接入点只在需要时同样处理。
- 跨频段切换会整机 `wifi reload`，因为旧射频上的 STA 接口必须一起摘掉。

## 落盘行为（flash 寿命）

运行期不写 flash，只有真正改动配置时才落盘：

| 文件 | 位置 | 性质 |
|---|---|---|
| `wisp-multi.status` / `.cand` / `.scan` / `.pending` / `.fail` | `/var/run/` → `/tmp` | tmpfs，内存 |
| `wisp-multi.log` | `/var/log/` → `/tmp/log` | tmpfs，内存（重启清空） |

真正的 flash 写入只有两处：

- **切换接入点**：`uci commit wireless`，约 1 KB，一次切换写一次。值没有变化时跳过 commit（用 `uci changes` 判空）。
- **保存/删除接入点、提权重**：`uci commit wisp-multi`，只在你点确定时发生。

启动、扫描、排序、状态刷新、日志、失败冷却记录都不碰 flash。日志放在内存是刻意取舍：重启丢日志，换 flash 零磨损。

## 内存占用

插件本身很轻，实测在 H3C RC3000 v2（IPQ5018，170 MB 可用）上：

| 项 | 实测 |
|---|---|
| 守护进程常驻 | 约 1.5 MB |
| 扫描期间相关进程合计峰值 | 约 8 MB（瞬时，扫完即释放） |
| 切换期间最低可用内存 | 约 26 MB（未触底） |

真正吃内存的是无线重启：`wifi reload` 会把两个频段的 hostapd/wpad 全部重建。所以默认 `reload_all 0`，切换时只 `wifi down/up` 目标 radio，另一个频段的 AP 不受影响，重建的 hostapd 只有一份，峰值明显更低，断网时间也更短。配置没有实际变化时连重启都跳过。

## 安装

### 方式一：apk 包（推荐）

从 Releases 或 CI artifact 拿到 `luci-app-wisp-multi-1.0.0-r1.apk`，传到路由器：

```sh
scp luci-app-wisp-multi-1.0.0-r1.apk root@192.168.1.1:/tmp/
ssh root@192.168.1.1
apk add --allow-untrusted /tmp/luci-app-wisp-multi-1.0.0-r1.apk
```

装完刷新 LuCI，菜单在 **网络 → 无线万能中继**。

### 方式二：直接拷文件（不打包）

```sh
./install.sh root@192.168.1.1
```

脚本会把 `root/` 和 `htdocs/` 同步到设备、补可执行位、清 LuCI 缓存并启用服务。适合边改边试。

### 依赖

`luci-base`、`iwinfo`、`iw`、`jshn`（`/usr/share/libubox/jshn.sh`，用来解析 `ubus call iwinfo scan` 的 JSON）。固件里一般都有。

## 配置

### 页面上配

1. 打开 **网络 → 无线万能中继**，先开「启用 WISP」。
2. 点「搜索 WiFi」，扫到上游后点「添加」，填密码、频段、**权重**（0–99）。
3. 保存后守护进程立刻重扫并决策。

「提权重」按钮会把该接入点的权重抬到当前最高值 +10（上限 99），等价于「优先连它」。

### 命令行配

```sh
uci set wisp-multi.globals.enabled='1'
uci set wisp-multi.globals.section='wwan'      # wireless 里 mode=sta 的 section 名
uci set wisp-multi.globals.radio='radio1'
uci set wisp-multi.globals.scan_interval='600'
uci set wisp-multi.globals.min_rssi='-78'

uci set wisp-multi.home='uplink'
uci set wisp-multi.home.ssid='Home-5G'
uci set wisp-multi.home.encryption='psk2'
uci set wisp-multi.home.key='yourpassword'
uci set wisp-multi.home.band='5g'
uci set wisp-multi.home.priority='20'          # 权重 0-99

uci set wisp-multi.office='uplink'
uci set wisp-multi.office.ssid='Office-5G'
uci set wisp-multi.office.encryption='psk2'
uci set wisp-multi.office.key='yourpassword'
uci set wisp-multi.office.band='5g'
uci set wisp-multi.office.priority='10'

uci commit wisp-multi
/etc/init.d/wisp-multi enable
/etc/init.d/wisp-multi restart
```

### 参数

| 项 | 默认 | 说明 |
|---|---|---|
| `enabled` | 0 | 总开关 |
| `section` | 空 | `mode=sta` 的 wifi-iface 名，留空则自动找第一个 |
| `radio` | 空 | 上联射频，留空跟随 `section` 的 `device` |
| `scan_interval` | 600 | 已连接时的扫描周期（秒） |
| `retry_interval` | 15 | 未连接时的重试周期（秒） |
| `min_rssi` | -78 | 低于此值视为不可连 |
| `lost_timeout` | 45 | 当前 AP 从扫描结果消失多久判掉线（秒） |
| `min_dwell` | 120 | 两次切换的最小间隔（秒） |
| `follow_channel` | 1 | 切过去时是否跟随目标 AP 的信道 |
| `auto_switch` | 1 | 是否允许自动切换（关掉就只能手动点） |
| `wan_priority` | 0 | 开则 WAN 口有网时暂停 WISP |
| `reload_all` | 1 | 1 = `wifi reload`，0 = 只重启该射频 |
| `dry_run` | 0 | 1 = 只记日志不真改配置 |

## 命令行工具

```sh
wisp-multi-ctl status     # 当前状态、正在连的 AP、候选列表（JSON）
wisp-multi-ctl profiles   # 已保存的接入点
wisp-multi-ctl scan       # 主动扫一次附近的 WiFi
wisp-multi-ctl switch home  # 手动切到某接入点
wisp-multi-ctl log 50     # 最近 50 行日志
```

日志在 `/var/log/wisp-multi.log`，同时进 `logread -e wisp-multi`。

## 编译 apk

本包是纯 shell + JS + JSON 的 `noarch` 包，不需要 OpenWrt SDK：

```sh
./make-apk.sh          # 需要 docker（macOS 可 colima）
```

也可以直接推 GitHub，`.github/workflows/build-apk.yml` 用 `alpine:3.23` 里的 `apk mkpkg` 出包并上传 artifact。字段只写 `name/version/arch/description/license/origin/maintainer/url/depends`——`apk mkpkg` 不接受 `installed-size`、`file-size` 这类 info。

## 排查

**一直不切换**
看 `wisp-multi-ctl status` 里的 `candidates` 是否为空：
- 空 → 扫描没扫到，或 SSID/频段对不上，或信号低于 `min_rssi`；
- 有 → 看 `reason` 字段，常见是「切换冷却中」（`min_dwell` 内）或「自动切换已关闭」。

**切过去连不上**
多为密码错或加密方式不对（`psk2` / `sae` / `sae-mixed`）。先把 `dry_run=1` 打开，看日志里打算切到哪个 BSSID，再手动改 `wireless` 验证。

**切换后 WAN 侧短暂断流**
切换本质是 `wifi reload` 重启 STA 接口，DHCP 要重新拿地址，正常 5–15 秒。想更快就设 `reload_all=0`，只重启上联那个射频。

**NSS 机器上 5G 上联偶发断流**
这是 IPQ50xx + NSS 的已知问题（hostapd 统计不到 offload 流量、`max_inactivity` 误判），不是本插件造成的。本插件只负责「断了就换下一个」，不解决底层掉线。

## 目录

```
Makefile                                   OpenWrt 包定义
root/usr/lib/wisp-multi/common.sh          配置读取 / 扫描 / 候选 / 决策 / 应用
root/usr/sbin/wisp-multi                   守护进程（procd 拉起）
root/usr/sbin/wisp-multi-ctl               命令行工具
root/etc/init.d/wisp-multi                 procd 服务
root/etc/config/wisp-multi                 默认配置
root/usr/share/luci/menu.d/                菜单
root/usr/share/rpcd/acl.d/                 权限
htdocs/luci-static/resources/view/wisp-multi/overview.js   LuCI 页面
```

## License

MIT
