#!/bin/sh
#
# 直接同步到设备（不打包 apk）。
# 用法：./install.sh root@192.168.1.1
#
set -eu

TARGET=${1:-}
[ -n "$TARGET" ] || { echo "用法：$0 root@<路由器IP>" >&2; exit 1; }

BASE=$(cd "$(dirname "$0")" && pwd)

echo "==> 备份设备上的旧配置（如果有）"
ssh "$TARGET" '[ -f /etc/config/wisp-multi ] && cp /etc/config/wisp-multi /etc/config/wisp-multi.bak || true'

echo "==> 同步文件"
tar -C "$BASE/root" -cf - . | ssh "$TARGET" 'tar -C / -xf -'
tar -C "$BASE/htdocs" -cf - . | ssh "$TARGET" 'tar -C /www -xf -'

echo "==> 补可执行位、清缓存、启用服务"
ssh "$TARGET" '
	chmod +x /usr/sbin/wisp-multi /usr/sbin/wisp-multi-ctl /etc/init.d/wisp-multi
	rm -f /tmp/luci-indexcache* 2>/dev/null
	rm -rf /tmp/luci-modulecache 2>/dev/null
	/etc/init.d/rpcd reload 2>/dev/null
	/etc/init.d/wisp-multi enable
	if /etc/init.d/wisp-multi running; then /etc/init.d/wisp-multi restart; fi
	echo "已安装。菜单：网络 → 无线万能中继"
'
