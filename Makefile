#
# Copyright (C) 2026 Quens
#
# This is free software, licensed under the MIT License.
#

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-wisp-multi
PKG_VERSION:=1.0.0
PKG_RELEASE:=1

PKG_LICENSE:=MIT
PKG_MAINTAINER:=Quens <quens@189.cn>

LUCI_TITLE:=LuCI multi-uplink WISP failover
LUCI_DESCRIPTION:=Store several upstream APs with manual weights (0-99). Connect to the highest weight, fall back to the best connectable one, rescan every 10 minutes, and switch back when a higher-weight AP returns.
LUCI_DEPENDS:=+luci-base +iwinfo +iw +jshn
LUCI_PKGARCH:=all

define Package/luci-app-wisp-multi/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}$${PKG_INSTROOT}" ] && exit 0
rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache
/etc/init.d/rpcd reload >/dev/null 2>&1
/etc/init.d/wisp-multi enable >/dev/null 2>&1
exit 0
endef

LUCI_MK := $(TOPDIR)/feeds/luci/luci.mk
ifeq ($(wildcard $(LUCI_MK)),)
  LUCI_MK := ../../luci.mk
endif
ifeq ($(wildcard $(LUCI_MK)),)
  LUCI_MK := $(TOPDIR)/luci.mk
endif

include $(LUCI_MK)

# call BuildPackage - OpenWrt buildroot signature
