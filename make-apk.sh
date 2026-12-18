#!/bin/sh
#
# 本地打 apk（不需要 OpenWrt SDK）。
# 本包是纯 shell/JS/JSON 的 noarch 包，用 apk-tools 3 的 `apk mkpkg` 直接封装。
#
# 依赖：docker（或 podman，把 ENGINE 换掉）
# 用法：./make-apk.sh
#
set -eu

BASE=$(cd "$(dirname "$0")" && pwd)
VERSION=1.0.0-r1
OUT="$BASE/luci-app-wisp-multi-$VERSION.apk"
ENGINE=${ENGINE:-docker}

command -v "$ENGINE" >/dev/null 2>&1 || {
	echo "找不到 $ENGINE。macOS 上可 brew install colima docker && colima start" >&2
	exit 1
}

rm -f "$OUT"

"$ENGINE" run --rm -v "$BASE":/src -w / alpine:3.23 sh -euc '
	mkdir -p /build/www
	cp -r /src/root/. /build/
	cp -r /src/htdocs/. /build/www/
	cp /src/packaging/post-install /tmp/post-install
	chmod +x /tmp/post-install
	chown -R 0:0 /build /tmp/post-install

	apk mkpkg \
		--info name:luci-app-wisp-multi \
		--info version:'"$VERSION"' \
		--info arch:noarch \
		--info description:"LuCI multi-uplink WISP auto-switch by weight for OpenWrt 25.12" \
		--info license:MIT \
		--info origin:luci-app-wisp-multi \
		--info maintainer:"Quens <quens@189.cn>" \
		--info url:https://github.com/Quens/luci-app-wisp-multi \
		--info depends:"luci-base iwinfo iw jshn" \
		--script post-install:/tmp/post-install \
		--files /build \
		--output /src/luci-app-wisp-multi-'"$VERSION"'.apk
'

ls -l "$OUT"
echo
echo "安装： scp $(basename "$OUT") root@192.168.1.1:/tmp/ && ssh root@192.168.1.1 apk add --allow-untrusted /tmp/$(basename "$OUT")"
