#!/bin/sh
# wisp-multi 共享函数库：配置读取、扫描、候选排序、决策、应用
# 被 /usr/sbin/wisp-multi 与 /usr/sbin/wisp-multi-ctl 共用

WISP_CFG=wisp-multi
WISP_RUN=${WISP_RUN:-/var/run}
WISP_STATUS=$WISP_RUN/wisp-multi.status
WISP_POKE=$WISP_RUN/wisp-multi.poke
WISP_CMD=$WISP_RUN/wisp-multi.cmd
WISP_LOG=${WISP_LOG:-/var/log/wisp-multi.log}
WISP_SCAN=$WISP_RUN/wisp-multi.scan
WISP_CAND=$WISP_RUN/wisp-multi.cand
WISP_FAIL=$WISP_RUN/wisp-multi.fail
WISP_PENDING=$WISP_RUN/wisp-multi.pending

TAB=$(printf '\t')

wisp_log() {
	logger -t wisp-multi "$*" 2>/dev/null
	echo "$(date '+%F %T') $*" >>"$WISP_LOG" 2>/dev/null
	if [ "$(wc -l <"$WISP_LOG" 2>/dev/null)" -gt 300 ] 2>/dev/null; then
		tail -n 300 "$WISP_LOG" >"$WISP_LOG.n" 2>/dev/null && mv "$WISP_LOG.n" "$WISP_LOG"
	fi
}

# JSON 字符串转义
wisp_esc() {
	printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/$TAB/ /g" -e 's/[[:cntrl:]]/ /g'
}

wisp_get() {	# wisp_get <globals 下的键> [默认值]
	local v
	v=$(uci -q get "$WISP_CFG.globals.$1" 2>/dev/null)
	if [ -n "$v" ]; then printf '%s' "$v"; else printf '%s' "$2"; fi
}

wisp_num() {	# 取数值，非法则用默认
	case "$1" in
		''|*[!0-9-]*) printf '%s' "$2" ;;
		*) printf '%s' "$1" ;;
	esac
}

# 权重：手工填的 0-99 整数，越大越优先；越界或非法值一律钳制，不让坏配置进决策
wisp_weight() {
	local n
	n=$(wisp_num "$1" 0)
	[ "$n" -lt 0 ] && n=0
	[ "$n" -gt 99 ] && n=99
	echo "$n"
}

wisp_load() {
	W_ENABLED=$(wisp_get enabled 0)
	W_AUTO=$(wisp_get auto_switch 1)
	W_SECTION=$(wisp_get section '')
	W_RADIO=$(wisp_get radio '')
	W_INTERVAL=$(wisp_num "$(wisp_get scan_interval 60)" 60)
	W_RETRY=$(wisp_num "$(wisp_get retry_interval 10)" 10)
	W_MIN_RSSI=$(wisp_num "$(wisp_get min_rssi -78)" -78)
	W_LOST=$(wisp_num "$(wisp_get lost_timeout 45)" 45)
	W_DWELL=$(wisp_num "$(wisp_get min_dwell 90)" 90)
	W_FOLLOW=$(wisp_get follow_channel 1)
	W_WANPRIO=$(wisp_get wan_priority 0)
	W_WAN=$(wisp_get wan_iface 'wan')
	W_DRY=$(wisp_get dry_run 0)
	W_RELOADALL=$(wisp_get reload_all 1)
	W_FAILT=$(wisp_num "$(wisp_get fail_timeout 45)" 45)
	W_COOL=$(wisp_num "$(wisp_get fail_cooldown 180)" 180)
	W_SCANFILE=$(wisp_get scan_file '')

	[ -n "$W_SECTION" ] || W_SECTION=$(wisp_find_sta_section)
	if [ -z "$W_RADIO" ] && [ -n "$W_SECTION" ]; then
		W_RADIO=$(uci -q get "wireless.$W_SECTION.device" 2>/dev/null)
	fi
}

# 找第一个 mode=sta 的 wifi-iface
wisp_find_sta_section() {
	local s
	for s in $(uci show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.[]*\)=wifi-iface$/\1/p'); do
		[ "$(uci -q get "wireless.$s.mode" 2>/dev/null)" = "sta" ] && { printf '%s' "$s"; return 0; }
	done
	return 1
}

# STA 无线接口名（如 phy1-sta0）
wisp_sta_ifname() {
	local d want
	want=$(uci -q get "wireless.$W_SECTION.ifname" 2>/dev/null)
	if [ -n "$want" ]; then
		iw dev "$want" info >/dev/null 2>&1 && { printf '%s' "$want"; return 0; }
	fi
	for d in $(iw dev 2>/dev/null | sed -n 's/^[[:space:]]*Interface \([^ ]*\)$/\1/p'); do
		# iw 对客户端接口报的是 "type managed"（老版本/部分驱动为 station）
		case "$(iw dev "$d" info 2>/dev/null | sed -n 's/^[[:space:]]*type \([a-z ]*\)$/\1/p')" in
			managed|station) printf '%s' "$d"; return 0 ;;
		esac
	done
	return 1
}

wisp_radio_band() {	# $1=radio
	local b hw ch
	b=$(uci -q get "wireless.$1.band" 2>/dev/null)
	[ -n "$b" ] && { printf '%s' "$b"; return 0; }
	hw=$(uci -q get "wireless.$1.hwmode" 2>/dev/null)
	case "$hw" in
		11a) printf '5g'; return 0 ;;
		11g|11b) printf '2g'; return 0 ;;
	esac
	ch=$(uci -q get "wireless.$1.channel" 2>/dev/null)
	case "$ch" in
		''|auto) return 1 ;;
	esac
	if [ "$ch" -le 14 ] 2>/dev/null; then printf '2g'; else printf '5g'; fi
}

wisp_band_of_freq() {
	local f=$1
	if [ "$f" -lt 2500 ] 2>/dev/null; then printf '2g'
	elif [ "$f" -lt 5925 ] 2>/dev/null; then printf '5g'
	else printf '6g'; fi
}

# 当前连接：设置 L_SSID / L_BSSID / L_SIGNAL / L_FREQ
wisp_read_link() {
	local out
	L_SSID=''; L_BSSID=''; L_SIGNAL=''; L_FREQ=''
	[ -n "$1" ] || return 1
	out=$(iw dev "$1" link 2>/dev/null) || return 1
	case "$out" in
		*"Not connected"*) return 1 ;;
	esac
	L_BSSID=$(printf '%s\n' "$out" | sed -n 's/^Connected to \([0-9a-fA-F:]*\).*/\1/p' | head -n1)
	L_SSID=$(printf '%s\n' "$out" | sed -n 's/^[[:space:]]*SSID: //p' | head -n1)
	L_SIGNAL=$(printf '%s\n' "$out" | sed -n 's/^[[:space:]]*signal: \(-\{0,1\}[0-9][0-9]*\) dBm.*/\1/p' | head -n1)
	L_FREQ=$(printf '%s\n' "$out" | sed -n 's/^[[:space:]]*freq: \([0-9.]*\).*/\1/p' | head -n1 | cut -d. -f1)
	[ -n "$L_SSID" ]
}

# band(2g/5g/6g) -> wireless 里的 wifi-device 名
wisp_radio_of_band() {
	local b=$1 r
	for r in $(uci show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.=]*\)=wifi-device$/\1/p'); do
		[ "$(uci -q get "wireless.$r.band" 2>/dev/null)" = "$b" ] && { printf '%s' "$r"; return 0; }
	done
	return 1
}

# radio 名 -> 该 radio 上的一个可用接口（优先 STA，避免扫描打断 AP）
wisp_iface_of_radio() {
	local r=$1 all i
	all=$(ubus call network.wireless status 2>/dev/null | jsonfilter -e "@.$r.interfaces[*].ifname" 2>/dev/null)
	i=$(printf '%s\n' "$all" | grep 'sta' | sed -n '1p')
	[ -n "$i" ] || i=$(printf '%s\n' "$all" | grep -v '^$' | sed -n '1p')
	[ -n "$i" ] || return 1
	printf '%s' "$i"
}

# 扫描：输出 TSV  signal  channel  freq  bssid  ssid
wisp_scan() {
	local dev=$1 keys k sig ch freq bssid ssid
	[ -n "$dev" ] || return 1
	ubus call iwinfo scan "{\"device\":\"$dev\"}" >"$WISP_SCAN" 2>/dev/null || return 1
	[ -s "$WISP_SCAN" ] || return 1
	json_cleanup 2>/dev/null
	json_load "$(cat "$WISP_SCAN")" 2>/dev/null || return 1
	json_select results 2>/dev/null || return 1
	json_get_keys keys 2>/dev/null
	for k in $keys; do
		json_select "$k" 2>/dev/null || continue
		json_get_var ssid ssid 2>/dev/null
		json_get_var bssid bssid 2>/dev/null
		json_get_var sig signal 2>/dev/null
		json_get_var ch channel 2>/dev/null
		json_get_var freq frequency 2>/dev/null
		[ -n "$freq" ] || json_get_var freq mhz 2>/dev/null
		if json_select encryption 2>/dev/null; then
			json_get_var sec enabled 2>/dev/null
			json_select .. 2>/dev/null
		else
			sec=''
		fi
		json_select .. 2>/dev/null
		[ -n "$ssid" ] || continue
		[ -n "$freq" ] || freq=0
		case "$sec" in true|1) sec=true ;; *) sec=false ;; esac
		printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$sig" "$ch" "$freq" "$bssid" "$ssid" "$sec"
	done
}

# 建候选表：TSV  priority  signal  name  channel  freq  bssid  ssid
# $1=扫描文件  $2=radio 频段
wisp_build_candidates() {
	local f=$1 band=$2 s ssid prio bnd lock best
	: >"$WISP_CAND"
	# 扫描结果可能为空（隐藏 SSID 或扫不到），标了 hidden 的接入点仍要进候选
	[ -f "$f" ] || return 0
	for s in $(uci show "$WISP_CFG" 2>/dev/null | sed -n "s/^$WISP_CFG\.\([^=]*\)=uplink$/\1/p"); do
		[ "$(uci -q get "$WISP_CFG.$s.enabled" 2>/dev/null)" = "0" ] && continue
		wisp_is_cooling "$s" && continue
		ssid=$(uci -q get "$WISP_CFG.$s.ssid" 2>/dev/null)
		[ -n "$ssid" ] || continue
		prio=$(wisp_weight "$(uci -q get "$WISP_CFG.$s.priority" 2>/dev/null)")
		bnd=$(uci -q get "$WISP_CFG.$s.band" 2>/dev/null)
		[ -n "$bnd" ] || bnd=auto
		lock=$(uci -q get "$WISP_CFG.$s.bssid" 2>/dev/null)
		best=$(awk -F'\t' -v ssid="$ssid" -v lock="$lock" -v band="$band" -v bnd="$bnd" '
			function bandof(f, c) {
				if (f >= 1000) return (f < 2500) ? "2g" : ((f < 5925) ? "5g" : "6g")
				if (c >= 1 && c <= 14) return "2g"
				if (c >= 32 && c <= 196) return "5g"
				if (c >= 1 && c <= 233) return "6g"
				return ""
			}
			BEGIN { best = -1000 }
			{
				b = bandof($3 + 0, $2 + 0)
				if ($5 != ssid) next
				if (bnd != "auto" && b != bnd) next
				if (lock != "" && $4 != lock) next
				sig = $1 + 0
				if (sig > best) { best = sig; line = $0 }
			}
			END { if (line != "") print line }
		' "$f")
		if [ -z "$best" ]; then
			# 隐藏 SSID：扫描里根本不出现，按占位信号直接进候选，能不能用靠连接结果判断
			if [ "$(uci -q get "$WISP_CFG.$s.hidden" 2>/dev/null)" = "1" ]; then
				printf '%s\t-95\t%s\t\t\t%s\t%s\n' "$prio" "$s" "$lock" "$ssid" >>"$WISP_CAND"
			fi
			continue
		fi
		printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
			"$prio" "$(printf '%s' "$best" | cut -f1)" "$s" \
			"$(printf '%s' "$best" | cut -f2)" "$(printf '%s' "$best" | cut -f3)" \
			"$(printf '%s' "$best" | cut -f4)" "$(printf '%s' "$best" | cut -f5)" \
			>>"$WISP_CAND"
	done
	# 排序：权重高的在前，同权重信号强的在前
	# 不用 sort：busybox sort 不支持 -k1,1nr 这类 key 修饰符组合，候选数很少，awk 冒泡足够
	if [ -s "$WISP_CAND" ]; then
		awk -F'\t' '
			{ p[NR] = $1 + 0; g[NR] = $2 + 0; line[NR] = $0 }
			END {
				for (i = 1; i <= NR; i++)
					for (j = i + 1; j <= NR; j++)
						if (p[j] > p[i] || (p[j] == p[i] && g[j] > g[i])) {
							t = p[i]; p[i] = p[j]; p[j] = t
							t = g[i]; g[i] = g[j]; g[j] = t
							t = line[i]; line[i] = line[j]; line[j] = t
						}
				for (i = 1; i <= NR; i++) print line[i]
			}
		' "$WISP_CAND" >"$WISP_CAND.s" 2>/dev/null && mv "$WISP_CAND.s" "$WISP_CAND"
	fi
}

wisp_cand_field() {	# wisp_cand_field <行> <列>
	printf '%s' "$1" | cut -f"$2"
}

# 决策：纯权重模型
#   1) 候选 = 启用的 profile ∩ 扫描到的 AP ∩ 信号达标 ∩ 频段匹配
#   2) 候选按「权重降序、同权重信号降序」排序
#   3) 未连接 -> 连最优；已连最优 -> 保持
#   4) 当前不可用（掉线/信号过低）-> 连最优
#   5) 最优权重高于当前 -> 切过去；同权重 -> 保持（不因信号抖动来回切）
# 该 SSID 对应的 profile 是否标了隐藏（1/0）
wisp_profile_hidden() {
	local ssid=$1 s
	for s in $(uci show "$WISP_CFG" 2>/dev/null | sed -n "s/^$WISP_CFG\.\([^=]*\)=uplink$/\1/p"); do
		if [ "$(uci -q get "$WISP_CFG.$s.ssid" 2>/dev/null)" = "$ssid" ]; then
			[ "$(uci -q get "$WISP_CFG.$s.hidden" 2>/dev/null)" = "1" ] && { echo 1; return; }
			echo 0; return
		fi
	done
	echo 0
}

# 当前连着的接入点权重；没连或没有匹配的 profile 返回 -1
wisp_current_prio() {
	local s ssid
	[ -n "$L_SSID" ] || { echo -1; return; }
	for s in $(uci show "$WISP_CFG" 2>/dev/null | sed -n "s/^$WISP_CFG\.\([^=]*\)=uplink$/\1/p"); do
		ssid=$(uci -q get "$WISP_CFG.$s.ssid" 2>/dev/null)
		if [ "$ssid" = "$L_SSID" ]; then
			wisp_weight "$(uci -q get "$WISP_CFG.$s.priority" 2>/dev/null)"
			return
		fi
	done
	echo -1
}

# 哪些频段需要额外扫：profile 里权重比当前连接更高的、且不在当前频段
wisp_extra_bands() {	# <当前 band> <当前权重>
	local curband=$1 curprio=${2:--1} s b p
	for s in $(uci show "$WISP_CFG" 2>/dev/null | sed -n "s/^$WISP_CFG\.\([^=]*\)=uplink$/\1/p"); do
		[ "$(uci -q get "$WISP_CFG.$s.enabled" 2>/dev/null)" = "0" ] && continue
		b=$(uci -q get "$WISP_CFG.$s.band" 2>/dev/null)
		[ -n "$b" ] || b=auto
		[ "$b" = "$curband" ] && continue
		p=$(wisp_weight "$(uci -q get "$WISP_CFG.$s.priority" 2>/dev/null)")
		[ "$p" -gt "$curprio" ] 2>/dev/null || continue
		if [ "$b" = "auto" ]; then
			# 没指定频段：别的可用射频都扫一遍
			for xb in 2g 5g 6g; do
				[ "$xb" = "$curband" ] && continue
				[ -n "$(wisp_radio_of_band "$xb" 2>/dev/null)" ] && echo "$xb"
			done
		else
			echo "$b"
		fi
	done | awk '!seen[$0]++'
}

# ---- 关联失败冷却 ----------------------------------------------------------
# 切换后 fail_timeout 秒内没连上目标，就把该接入点冷却 fail_cooldown 秒，
# 避免“SSID 还在广播但连不上”时反复死磕同一个高权重 AP。

wisp_mark_fail() {	# wisp_mark_fail <section>
	local sid=$1 tmp="$WISP_FAIL.n"
	if [ -f "$WISP_FAIL" ]; then
		awk -F'	' -v s="$sid" '$1 != s' "$WISP_FAIL" >"$tmp" 2>/dev/null
	else
		: >"$tmp"
	fi
	printf '%s\t%s\n' "$sid" "$(date +%s)" >>"$tmp"
	mv "$tmp" "$WISP_FAIL"
}

wisp_clear_fail() {	# wisp_clear_fail <section>
	local sid=$1 tmp="$WISP_FAIL.n"
	[ -f "$WISP_FAIL" ] || return 0
	awk -F'	' -v s="$sid" '$1 != s' "$WISP_FAIL" >"$tmp" 2>/dev/null && mv "$tmp" "$WISP_FAIL"
	return 0
}

wisp_is_cooling() {	# 冷却中返回 0
	local sid=$1 ts now
	[ -f "$WISP_FAIL" ] || return 1
	now=$(date +%s)
	ts=$(awk -F'\t' -v s="$sid" '$1 == s { t = $2 } END { print t + 0 }' "$WISP_FAIL" 2>/dev/null)
	[ "${ts:-0}" -gt 0 ] || return 1
	[ $(( now - ts )) -lt "${W_COOL:-180}" ] && return 0
	return 1
}

wisp_decide() {
	local best cur_name cur_prio
	D_ACTION=none; D_NAME=''; D_REASON=''; D_PRIO=0; D_SIG=0

	best=$(head -n1 "$WISP_CAND" 2>/dev/null)

	# 当前连的是哪个 profile（按 SSID 匹配）
	cur_name=''; cur_prio=''
	if [ -n "$L_SSID" ]; then
		for s in $(uci show "$WISP_CFG" 2>/dev/null | sed -n "s/^$WISP_CFG\.\([^=]*\)=uplink$/\1/p"); do
			[ "$(uci -q get "$WISP_CFG.$s.ssid" 2>/dev/null)" = "$L_SSID" ] && { cur_name=$s; break; }
		done
		[ -n "$cur_name" ] && cur_prio=$(wisp_weight "$(uci -q get "$WISP_CFG.$cur_name.priority" 2>/dev/null)")
	fi
	[ -n "$cur_prio" ] || cur_prio=-1
	[ -n "$L_SIGNAL" ] || L_SIGNAL=0

	if [ -z "$best" ]; then
		D_ACTION=none; D_REASON='无可接入的接入点'; return
	fi

	local b_prio b_sig b_name b_ssid
	b_prio=$(wisp_cand_field "$best" 1)
	b_sig=$(wisp_cand_field "$best" 2)
	b_name=$(wisp_cand_field "$best" 3)
	b_ssid=$(wisp_cand_field "$best" 7)
	D_PRIO=$b_prio; D_SIG=$b_sig

	# 未连接：直接连权重最高的
	if [ -z "$L_SSID" ]; then
		D_ACTION=switch; D_NAME=$b_name
		D_REASON="未连接，接入权重最高的 ${b_ssid}（权重 ${b_prio}）"
		return
	fi

	# 已经在最优上
	if [ "$b_name" = "$cur_name" ]; then
		D_ACTION=stay; D_REASON="已接入权重最高的 ${b_ssid}（权重 ${b_prio}）"
		return
	fi

	# 当前是否已经不可用
	local dead=0
	if [ "$L_SIGNAL" -lt "$W_MIN_RSSI" ] 2>/dev/null; then
		dead=1
	fi
	if [ -n "$C_LOST_SINCE" ] && [ $(( $(date +%s) - C_LOST_SINCE )) -ge "$W_LOST" ]; then
		dead=1
	fi

	if [ "$dead" = "1" ]; then
		D_ACTION=switch; D_NAME=$b_name
		D_REASON="当前接入点不可用，改接 ${b_ssid}（权重 ${b_prio}）"
		return
	fi

	# 自动切换关闭
	if [ "$W_AUTO" != "1" ]; then
		D_ACTION=stay; D_REASON='自动切换已关闭'; return
	fi

	# 防抖冷却
	if [ -n "$C_LAST_SWITCH" ] && [ $(( $(date +%s) - C_LAST_SWITCH )) -lt "$W_DWELL" ]; then
		D_ACTION=stay; D_REASON='切换冷却中'; return
	fi

	# 权重更高才切
	if [ "$b_prio" -gt "$cur_prio" ] 2>/dev/null; then
		D_ACTION=switch; D_NAME=$b_name
		D_REASON="$b_ssid 权重更高（$b_prio > ${cur_prio}）"
		return
	fi

	D_ACTION=stay
	D_REASON="保持 ${L_SSID}（当前权重 ${cur_prio}，最优 ${b_prio}）"
}

# 应用某个 uplink：改 wireless 里 STA 的 ssid/加密/密钥/bssid，必要时跟随信道
wisp_apply() {	# wisp_apply <profile> <信道>
	local name=$1 ch=$2 ssid enc key lock
	ssid=$(uci -q get "$WISP_CFG.$name.ssid" 2>/dev/null)
	enc=$(uci -q get "$WISP_CFG.$name.encryption" 2>/dev/null)
	key=$(uci -q get "$WISP_CFG.$name.key" 2>/dev/null)
	lock=$(uci -q get "$WISP_CFG.$name.bssid" 2>/dev/null)
	[ -n "$ssid" ] || return 1
	[ -n "$enc" ] || enc=psk2

	if [ "$W_DRY" = "1" ]; then
		wisp_log "DRY-RUN 切换 -> $name ($ssid)"
		return 0
	fi

	uci set "wireless.$W_SECTION.ssid=$ssid"
	uci set "wireless.$W_SECTION.encryption=$enc"
	if [ -n "$key" ]; then
		uci set "wireless.$W_SECTION.key=$key"
	else
		uci -q delete "wireless.$W_SECTION.key"
	fi
	if [ -n "$lock" ]; then
		uci set "wireless.$W_SECTION.bssid=$lock"
	else
		uci -q delete "wireless.$W_SECTION.bssid"
	fi
	uci set "wireless.$W_SECTION.disabled=0"

	# 目标频段与当前射频不一致时，把 STA 挪到对应 radio
	local bnd r now xband=0
	bnd=$(uci -q get "$WISP_CFG.$name.band" 2>/dev/null)
	if [ -n "$bnd" ] && [ "$bnd" != "auto" ]; then
		r=$(wisp_radio_of_band "$bnd")
		now=$(uci -q get "wireless.$W_SECTION.device" 2>/dev/null)
		if [ -n "$r" ] && [ "$r" != "$now" ]; then
			uci set "wireless.$W_SECTION.device=$r"
			W_RADIO=$r
			xband=1
			wisp_log "上联频段切到 $bnd（$r）"
		fi
	fi

	# 跟随信道：只在本 radio 上改，避免不同信道时 STA 连不上同 radio 的 AP
	if [ "$W_FOLLOW" = "1" ] && [ -n "$ch" ] && [ -n "$W_RADIO" ]; then
		uci set "wireless.$W_RADIO.channel=$ch"
	fi

	# 值没变就不落盘也不重启无线：uci 对相同值不产生 change
	if [ -z "$(uci changes wireless 2>/dev/null)" ]; then
		wisp_log "无线配置未变化，跳过重启"
		return 0
	fi
	uci commit wireless

	if [ "$W_RELOADALL" = "1" ] || [ "$xband" = "1" ]; then
		# 跨频段必须整机 reload，否则旧 radio 上的 STA 接口摘不掉
		wifi reload
	else
		# 只重启目标 radio：另一个频段的 AP 不受影响，hostapd/wpad 只重建一份，内存峰值减半
		wifi down "$W_RADIO"
		sleep 1
		wifi up "$W_RADIO"
	fi

	sleep 8
	if wisp_read_link "$(wisp_sta_ifname)"; then
		wisp_log "已连接 $L_SSID ($L_BSSID) $L_SIGNAL dBm ch$ch"
	else
		wisp_log "切换后仍未连上 ${ssid}（稍后重试）"
	fi
	return 0
}
