'use strict';
'require view';
'require dom';
'require fs';
'require uci';
'require ui';
'require poll';

/*
 * 无线万能中继（多接入点）—— LuCI 页面
 *
 * 后端：
 *   /usr/sbin/wisp-multi       守护进程（扫描 / 排序 / 决策 / 切换）
 *   /usr/sbin/wisp-multi-ctl   给页面用的 CLI（status / scan / switch / log / poke）
 * 配置：/etc/config/wisp-multi
 */

var CTL = '/usr/sbin/wisp-multi-ctl';
var CFG = 'wisp-multi';

var ENC_OPTIONS = [
	[ 'psk2', 'WPA2-PSK' ],
	[ 'sae-mixed', 'WPA2/WPA3 混合' ],
	[ 'sae', 'WPA3-SAE' ],
	[ 'psk', 'WPA-PSK（老设备）' ],
	[ 'none', '无加密（开放）' ]
];

var BANDS = [
	[ 'auto', '自动' ],
	[ '2g', '2.4 GHz' ],
	[ '5g', '5 GHz' ],
	[ '6g', '6 GHz' ]
];

var STATE_TEXT = {
	up: [ _('已连接'), 'good' ],
	idle: [ _('未连接'), 'warning' ],
	switching: [ _('切换中'), 'warning' ],
	disabled: [ _('未启用'), 'notice' ],
	wan_priority: [ _('WAN 优先，已暂停'), 'notice' ],
	no_sta: [ _('缺少 STA 接口'), 'bad' ],
	stopped: [ _('服务未运行'), 'bad' ],
	init: [ _('启动中'), 'notice' ]
};

function bandText(b) {
	if (b == '5g') return '5 GHz';
	if (b == '6g') return '6 GHz';
	if (b == '2g') return '2.4 GHz';
	return _('未知');
}

function num(v, d) {
	var n = parseInt(v, 10);
	return isNaN(n) ? d : n;
}

function secName(s) { return s['.name'] || s.name; }

function lookup(list, key, def) {
	for (var i = 0; i < list.length; i++)
		if (list[i][0] == key)
			return list[i][1];
	return def || key;
}

function fmtUptime(sec) {
	sec = Math.max(0, num(sec, 0));
	var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600),
	    m = Math.floor(sec % 3600 / 60), s = sec % 60;
	if (d > 0)
		return '%d 天 %02d:%02d:%02d'.format(d, h, m, s);
	if (h > 0)
		return '%d:%02d:%02d'.format(h, m, s);
	return '%d 分 %02d 秒'.format(m, s);
}

function bar(signal) {
	var pct = Math.max(0, Math.min(100, Math.round((num(signal, -100) + 100) * 2)));
	var color = pct >= 60 ? '#2e7d32' : (pct >= 35 ? '#f9a825' : '#c62828');
	return E('span', { 'class': 'wisp-sig' }, [
		E('span', {
			'style': 'display:inline-block;width:46px;height:6px;background:#e0e0e0;border-radius:3px;vertical-align:middle;margin-right:6px;overflow:hidden'
		}, E('span', {
			'style': 'display:block;height:6px;width:%d%%;background:%s'.format(pct, color)
		})),
		'%s dBm'.format(signal)
	]);
}

function row(title, content) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, title),
		E('div', { 'class': 'cbi-value-field' }, content)
	]);
}

function ctl(args) {
	return fs.exec(CTL, args).then(function(res) {
		try {
			return JSON.parse(res.stdout || '{}');
		}
		catch (e) {
			return { error: res.stderr || _('返回内容无法解析') };
		}
	});
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load(CFG),
			uci.load('wireless')
		]);
	},

	render: function() {
		var self = this;

		this.container = E('div', { 'class': 'cbi-map' }, this.renderContent());

		poll.add(function() {
			return self.refreshStatus();
		}, 5);

		this.handleLog();

		return this.container;
	},

	/* ---------------- 取数 ---------------- */

	globals: function(k, d) {
		var v = uci.get(CFG, 'globals', k);
		return (v == null || v === '') ? d : v;
	},

	profiles: function() {
		var list = uci.sections(CFG, 'uplink').map(function(s) {
			return {
				sec: s,
				name: secName(s),
				ssid: s.ssid || '',
				enc: s.encryption || 'psk2',
				key: s.key || '',
				band: s.band || 'auto',
				priority: num(s.priority, 0),
				bssid: s.bssid || '',
				hidden: s.hidden == '1',
				enabled: s.enabled != '0'
			};
		});

		list.sort(function(a, b) { return b.priority - a.priority; });
		return list;
	},

	/* ---------------- 渲染 ---------------- */

	renderContent: function() {
		var self = this;

		this.statusBox = E('div', { 'class': 'cbi-section-node' },
			E('em', {}, _('读取状态…')));

		return [
			E('h2', {}, _('无线万能中继（多接入点）')),
			E('div', { 'class': 'cbi-map-descr' },
				_('给每个上游 WiFi 设一个权重：连接权重最高的；它不可连接时自动退到可连列表里权重最高的；定时扫描，发现权重更高的就切过去。')),

			this.renderSwitches(),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('运行状态')),
				this.statusBox
			]),

			this.renderProfiles(),
			this.renderScan(),
			this.renderAdvanced(),
			this.renderLog()
		];
	},

	renderSwitches: function() {
		var self = this;

		this.swEnabled = E('input', {
			'type': 'checkbox',
			'checked': (this.globals('enabled', '0') == '1') ? 'checked' : null
		});
		this.swAuto = E('input', {
			'type': 'checkbox',
			'checked': (this.globals('auto_switch', '1') == '1') ? 'checked' : null
		});
		this.swWan = E('input', {
			'type': 'checkbox',
			'checked': (this.globals('wan_priority', '0') == '1') ? 'checked' : null
		});

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('WISP 设置')),
			E('div', { 'class': 'cbi-section-node' }, [
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('WISP 网络')),
					E('div', { 'class': 'cbi-value-field' }, [
						this.swEnabled,
						E('div', { 'class': 'cbi-value-description' },
							_('关闭后守护进程只做监控，不改动无线配置。'))
					])
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('自动切换接入点')),
					E('div', { 'class': 'cbi-value-field' }, [
						this.swAuto,
						E('div', { 'class': 'cbi-value-description' },
							_('关闭后只在当前接入点掉线时保持原配置，不会主动换到信号更好的。'))
					])
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('WAN 口网络优先')),
					E('div', { 'class': 'cbi-value-field' }, [
						this.swWan,
						E('div', { 'class': 'cbi-value-description' },
							_('有线 WAN 可用时暂停 WISP，WAN 断开后自动恢复。'))
					])
				]),
				E('div', { 'class': 'cbi-page-actions' }, [
					E('button', {
						'class': 'cbi-button cbi-button-apply',
						'click': ui.createHandlerFn(this, 'handleSaveSwitches')
					}, _('保存设置'))
				])
			])
		]);
	},

	renderStatus: function(st) {
		var self = this;
		var a = st.active || null;
		var s = STATE_TEXT[st.state] || [ st.state || _('未知'), 'notice' ];
		var now = Math.floor(Date.now() / 1000);

		var rows = [
			row(_('连接状态'), E('span', { 'class': 'ifacebadge' }, [
				E('span', {
					'class': 'label ' + (s[1] == 'good' ? 'success' : (s[1] == 'bad' ? 'danger' : 'warning'))
				}, s[0]),
				st.reason ? E('span', { 'style': 'margin-left:8px;opacity:.8' }, st.reason) : ''
			])),
			row(_('接入 SSID'), a ? E('strong', {}, a.ssid || '—') : '—'),
			row(_('BSSID'), a ? (a.bssid || '—') : '—'),
			row(_('信号'), a ? bar(a.signal) : '—'),
			row(_('信道'), a && a.channel ? a.channel : '—'),
			row(_('连接时间'), (a && a.since) ? fmtUptime(now - a.since) : '—'),
			row(_('最近切换'), st.last_switch ? fmtUptime(now - st.last_switch) + _(' 前') : _('尚未切换')),
			row(_('受控接口'), '%s / %s'.format(st.section || '—', st.iface || '—'))
		];

		if (st.candidates && st.candidates.length) {
			var cands = st.candidates.map(function(c) {
				return E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td' }, E('strong', {}, c.ssid)),
					E('td', { 'class': 'td' }, c.channel || '—'),
					E('td', { 'class': 'td' }, bar(c.signal)),
					E('td', { 'class': 'td' }, String(c.priority))
				]);
			});

			rows.push(row(_('候选接入点'), E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, _('SSID')),
					E('th', { 'class': 'th' }, _('信道')),
					E('th', { 'class': 'th' }, _('信号')),
					E('th', { 'class': 'th' }, _('优先级'))
				])
			].concat(cands))));
		}

		return E('div', { 'class': 'cbi-section-node' }, rows);
	},

	refreshStatus: function() {
		var self = this;

		return ctl([ 'status' ]).then(function(st) {
			if (!self.statusBox)
				return;
			dom.content(self.statusBox, self.renderStatus(st || {}));
		}).catch(function() {});
	},

	renderProfiles: function() {
		var self = this;
		var list = this.profiles();

		var rows = list.length ? list.map(function(p, i) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, String(p.priority)),
				E('td', { 'class': 'td' },
					E('strong', {}, p.ssid || _('(空)')),
					p.hidden ? E('em', {}, _('（隐藏）')) : ''),
				E('td', { 'class': 'td' }, lookup(BANDS, p.band, p.band)),
				E('td', { 'class': 'td' },
					lookup(ENC_OPTIONS, p.enc, p.enc) +
					(p.enc != 'none' ? (p.key ? _('（已设密码）') : _('（未设密码）')) : '')),
				E('td', { 'class': 'td' }, p.enabled ? _('启用') : _('停用')),
				E('td', { 'class': 'td' }, E('div', { 'class': 'nowrap' }, [
					E('button', {
						'class': 'cbi-button cbi-button-apply',
						'click': ui.createHandlerFn(self, 'handleConnect', p)
					}, _('连接')), ' ',
					E('button', {
						'class': 'cbi-button',
						'click': ui.createHandlerFn(self, 'handlePromote', p)
					}, _('提权重')), ' ',
					E('button', {
						'class': 'cbi-button cbi-button-edit',
						'click': ui.createHandlerFn(self, 'openEditor', p)
					}, _('编辑')), ' ',
					E('button', {
						'class': 'cbi-button cbi-button-remove',
						'click': ui.createHandlerFn(self, 'handleDelete', p)
					}, _('删除'))
				]))
			]);
		}) : [
			E('tr', { 'class': 'tr' }, E('td', { 'class': 'td', 'colspan': 7 },
				E('em', {}, _('还没有保存任何接入点，点下面的「添加接入点」或上面的「搜索 WiFi」'))))
		];

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('已保存的接入点')),
			E('div', { 'class': 'cbi-section-node' }, [
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('权重')),
						E('th', { 'class': 'th' }, _('SSID')),
						E('th', { 'class': 'th' }, _('频段')),
						E('th', { 'class': 'th' }, _('加密')),
						E('th', { 'class': 'th' }, _('状态')),
						E('th', { 'class': 'th' }, _('操作'))
					])
				].concat(rows)),
				E('div', { 'class': 'cbi-page-actions' }, [
					E('button', {
						'class': 'cbi-button cbi-button-add',
						'click': ui.createHandlerFn(this, 'openEditor', null)
					}, _('添加接入点'))
				])
			])
		]);
	},

	renderScan: function() {
		var self = this;

		this.scanBox = E('div', { 'class': 'cbi-section-node' },
			E('em', {}, _('点「搜索 WiFi」扫描附近接入点。')));

		this.scanBand = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'auto', 'selected': 'selected' }, _('自动（上联频段）')),
			E('option', { 'value': '2g' }, _('2.4 GHz')),
			E('option', { 'value': '5g' }, _('5 GHz')),
			E('option', { 'value': 'all' }, _('全部频段'))
		]);

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('附近无线网络')),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('扫描频段')),
				E('div', { 'class': 'cbi-value-field' }, [
					this.scanBand,
					E('div', { 'class': 'cbi-value-description' },
						_('上联在 5G 时也能扫 2.4G：选上对应频段再点「搜索 WiFi」。借用该频段接口扫描，那边的 WiFi 会闪断一两秒。'))
				])
			]),
			this.scanBox,
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'cbi-button cbi-button-action',
					'click': ui.createHandlerFn(this, 'handleScan')
				}, _('搜索 WiFi'))
			])
		]);
	},

	renderAdvanced: function() {
		var self = this;

		function numField(key, title, desc, def, min, max) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, title),
				E('div', { 'class': 'cbi-value-field' }, [
					E('input', {
						'class': 'cbi-input-text',
						'type': 'number',
						'min': String(min),
						'max': String(max),
						'value': self.globals(key, String(def)),
						'data-key': key
					}),
					desc ? E('div', { 'class': 'cbi-value-description' }, desc) : ''
				])
			]);
		}

		this.advBox = E('div', { 'class': 'cbi-section-node' }, [
			numField('scan_interval', _('扫描间隔（秒）'), _('连上时多久扫一次，默认 600 秒 = 10 分钟。扫描会造成极短的空口占用。'), 600, 60, 3600),
			numField('retry_interval', _('重试间隔（秒）'), _('断开时多久重扫一次，默认 15 秒。'), 15, 5, 300),
			numField('min_rssi', _('最低信号（dBm）'), _('低于该值视为不可连接，退到下一个权重最高的。'), -78, -95, -40),
			numField('lost_timeout', _('掉线判定（秒）'), _('当前接入点从扫描结果里消失多久后判定掉线。'), 45, 10, 600),
			numField('min_dwell', _('切换冷却（秒）'), _('两次切换之间的最小间隔，防止来回跳。'), 120, 10, 900)
		]);

		var follow = E('input', {
			'type': 'checkbox',
			'checked': (this.globals('follow_channel', '1') == '1') ? 'checked' : null
		});
		var reloadAll = E('input', {
			'type': 'checkbox',
			'checked': (this.globals('reload_all', '1') == '1') ? 'checked' : null
		});
		this.advFollow = follow;
		this.advReloadAll = reloadAll;

		this.advBox.appendChild(E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('跟随接入点信道')),
			E('div', { 'class': 'cbi-value-field' }, [
				follow,
				E('div', { 'class': 'cbi-value-description' },
					_('切换时把本机 radio 的信道改成目标 AP 的信道（hostapd 与 STA 必须同信道）。'))
			])
		]));
		this.advBox.appendChild(E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('切换时重载全部无线')),
			E('div', { 'class': 'cbi-value-field' }, [
				reloadAll,
				E('div', { 'class': 'cbi-value-description' },
					_('勾选 = wifi reload（所有 radio 重启，最稳）；不勾 = 只重启承载 STA 的那个 radio。'))
			])
		]));

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('高级参数')),
			this.advBox,
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'cbi-button cbi-button-save',
					'click': ui.createHandlerFn(this, 'handleSaveAdvanced')
				}, _('保存高级参数'))
			])
		]);
	},

	renderLog: function() {
		var self = this;

		this.logBox = E('pre', {
			'style': 'max-height:260px;overflow:auto;font-size:12px;line-height:1.5;margin:0'
		}, _('读取中…'));

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('运行日志')),
			this.logBox,
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'cbi-button',
					'click': ui.createHandlerFn(this, 'handleLog')
				}, _('刷新日志'))
			])
		]);
	},

	/* ---------------- 行为 ---------------- */

	applyConfig: function(msg) {
		var self = this;

		return uci.save()
			.then(function() {
				return fs.exec('/sbin/uci', [ 'commit', CFG ]).catch(function() {
					return fs.exec('/usr/sbin/uci', [ 'commit', CFG ]);
				});
			})
			.then(function(res) {
				if (res.code != 0)
					throw new Error(res.stderr || _('uci commit 失败'));
				return fs.exec(CTL, [ 'poke' ]).catch(function() {});
			})
			.then(function() {
				ui.addNotification(null, E('p', msg), 'info');
				return self.reload();
			})
			.catch(function(err) {
				ui.addNotification(null,
					E('p', _('保存失败：%s').format(err && err.message || err)), 'danger');
			});
	},

	reload: function() {
		var self = this;

		// LuCI 的 uci.load 对已加载过的包直接短路，必须 unload 才能读到刚写入的值
		if (typeof uci.unload === 'function')
			uci.unload(CFG);

		return uci.load(CFG).then(function() {
			self.container = dom.content(self.container, self.renderContent()) || self.container;
			return self.refreshStatus();
		});
	},

	handleSaveSwitches: function() {
		uci.set(CFG, 'globals', 'enabled', this.swEnabled.checked ? '1' : '0');
		uci.set(CFG, 'globals', 'auto_switch', this.swAuto.checked ? '1' : '0');
		uci.set(CFG, 'globals', 'wan_priority', this.swWan.checked ? '1' : '0');

		return this.applyConfig(_('设置已保存'));
	},

	handleSaveAdvanced: function() {
		var self = this;
		var inputs = this.advBox.querySelectorAll('input[data-key]');

		for (var i = 0; i < inputs.length; i++)
			uci.set(CFG, 'globals', inputs[i].getAttribute('data-key'),
				String(num(inputs[i].value, 0)));

		uci.set(CFG, 'globals', 'follow_channel', this.advFollow.checked ? '1' : '0');
		uci.set(CFG, 'globals', 'reload_all', this.advReloadAll.checked ? '1' : '0');

		return this.applyConfig(_('高级参数已保存'));
	},

	openEditor: function(p) {
		var self = this;
		p = p || {};
		var isNew = !p.name;
		var refs = {};
		// profiles() 给的是 encryption，扫描加入给的是 enc，两种都要认
		var enc = p.enc || p.encryption || 'psk2';

		refs.ssid = E('input', {
			'class': 'cbi-input-text',
			'type': 'text',
			'maxlength': '32',
			'value': p.ssid || '',
			'placeholder': _('上游 WiFi 名称')
		});

		refs.enc = E('select', { 'class': 'cbi-input-select' },
			ENC_OPTIONS.map(function(o) {
				return E('option', {
					'value': o[0],
					'selected': (enc == o[0]) ? 'selected' : null
				}, o[1]);
			}));

		refs.key = E('input', {
			'class': 'cbi-input-password',
			'type': 'password',
			'maxlength': '63',
			'value': p.key || ''
		});

		refs.band = E('select', { 'class': 'cbi-input-select' },
			BANDS.map(function(o) {
				return E('option', {
					'value': o[0],
					'selected': ((p.band || 'auto') == o[0]) ? 'selected' : null
				}, o[1]);
			}));

		refs.priority = E('input', {
			'class': 'cbi-input-text',
			'type': 'number',
			'min': '0',
			'max': '99',
			'step': '1',
			'placeholder': '0-99',
			'value': (p.priority != null) ? String(p.priority) : '10'
		});

		refs.bssid = E('input', {
			'class': 'cbi-input-text',
			'type': 'text',
			'placeholder': _('留空 = 不限（同一 SSID 的任意 AP 都可以）'),
			'value': isNew ? '' : (p.bssid || '')
		});

		refs.hidden = E('input', {
			'type': 'checkbox',
			'checked': p.hidden ? 'checked' : null
		});

		refs.enabled = E('input', {
			'type': 'checkbox',
			'checked': (!isNew && p.enabled === false) ? null : 'checked'
		});

		ui.showModal(isNew ? _('添加接入点') : _('编辑接入点：%s').format(p.ssid || p.name), [
			E('div', { 'class': 'cbi-section' }, [
				row(_('SSID'), refs.ssid),
				row(_('加密'), refs.enc),
				row(_('密码'), refs.key),
				row(_('频段'), refs.band),
				row(_('权重'),
					E('div', {}, [
						refs.priority,
						E('div', { 'class': 'cbi-value-description' },
							_('手工填 0-99，数值越大越优先。例如 A 设 20、B 设 10：在 A 上时保持 A；A 掉线退到 B；A 恢复后下一次扫描就切回 A。权重相同时取信号强的。'))
					])),
				row(_('锁定 BSSID'), refs.bssid),
				row(_('隐藏 SSID'), refs.hidden),
				row(_('启用'), refs.enabled)
			]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('取消')), ' ',
				E('button', {
					'class': 'cbi-button cbi-button-positive important',
					'click': ui.createHandlerFn(this, 'handleSaveProfile', refs, isNew ? null : p.name)
				}, _('保存'))
			])
		], 'cbi-modal');
	},

	handleSaveProfile: function(refs, name) {
		var self = this;
		var ssid = (refs.ssid.value || '').trim();
		var enc = refs.enc.value;
		var key = refs.key.value || '';
		var bssid = (refs.bssid.value || '').trim();

		if (!ssid) {
			ui.addNotification(null, E('p', _('SSID 不能为空')), 'danger');
			return;
		}
		if (enc != 'none' && (key.length < 8 || key.length > 63)) {
			ui.addNotification(null, E('p', _('WPA 密码需为 8–63 个字符')), 'danger');
			return;
		}
		if (bssid && !/^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(bssid)) {
			ui.addNotification(null, E('p', _('BSSID 格式应为 aa:bb:cc:dd:ee:ff')), 'danger');
			return;
		}

		var wraw = (refs.priority.value || '').trim();
		var weight = parseInt(wraw, 10);
		if (wraw === '' || isNaN(weight) || weight < 0 || weight > 99 || String(weight) !== wraw.replace(/^\+/, '')) {
			ui.addNotification(null, E('p', _('权重需为 0-99 的整数')), 'danger');
			return;
		}

		ui.hideModal();

		// 统一由后端写入 uci，前端只负责收集字段，避免多字段 set + 缓存导致列表不刷新
		return fs.exec(CTL, [
			'setprofile',
			name || '-',
			ssid,
			enc,
			key,
			refs.band.value,
			String(weight),
			bssid,
			refs.enabled.checked ? '1' : '0',
			refs.hidden.checked ? '1' : '0'
		]).then(function(res) {
			var out = (res.stdout || '').trim();
			if (res.code != 0 || out.indexOf('"ok":true') < 0)
				throw new Error(out || (res.stderr || '').trim() || _('写入失败'));
			return fs.exec(CTL, [ 'poke' ]).catch(function() {});
		}).then(function() {
			ui.addNotification(null, E('p', _('接入点 %s 已保存').format(ssid)), 'info');
			return self.reload();
		}).catch(function(err) {
			ui.addNotification(null,
				E('p', _('保存失败：%s').format(err && err.message || err)), 'danger');
		});
	},

	handleDelete: function(p) {
		var self = this;

		ui.showModal(_('删除接入点'), [
			E('p', {}, _('确定删除「%s」？').format(p.ssid || p.name)),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('取消')), ' ',
				E('button', {
					'class': 'cbi-button cbi-button-negative important',
					'click': ui.createHandlerFn(this, 'doDelete', p)
				}, _('删除'))
			])
		], 'cbi-modal');
	},

	doDelete: function(p) {
		uci.remove(CFG, p.name);
		ui.hideModal();
		return this.applyConfig(_('已删除 %s').format(p.ssid || p.name));
	},

	handlePromote: function(p) {
		var max = 0;
		this.profiles().forEach(function(x) { max = Math.max(max, x.priority); });
		if (max >= 99 && p.priority >= 99) {
			ui.addNotification(null, E('p', _('已是最高权重 99')), 'info');
			return Promise.resolve();
		}
		var next = Math.min(99, max + 10);
		var self = this;
		return fs.exec(CTL, [ 'setweight', p.name, String(next) ]).then(function(res) {
			var out = (res.stdout || '').trim();
			if (res.code != 0 || out.indexOf('"ok":true') < 0)
				throw new Error(out || (res.stderr || '').trim() || _('写入失败'));
			return fs.exec(CTL, [ 'poke' ]).catch(function() {});
		}).then(function() {
			ui.addNotification(null,
				E('p', _('%s 的权重设为 %d').format(p.ssid || p.name, next)), 'info');
			return self.reload();
		}).catch(function(err) {
			ui.addNotification(null,
				E('p', _('提权重失败：%s').format(err && err.message || err)), 'danger');
		});
	},

	handleConnect: function(p) {
		var self = this;

		return ctl([ 'switch', p.name ]).then(function(st) {
			var ok = st && st.active && st.active.ssid == p.ssid;
			ui.addNotification(null,
				E('p', ok ? _('已连接到 %s').format(p.ssid)
				          : _('切换命令已下发，正在重连（状态：%s）').format(st && st.state || '?')) ,
				ok ? 'info' : 'warning');
			return self.refreshStatus();
		}).catch(function(err) {
			ui.addNotification(null, E('p', _('切换失败：%s').format(err.message || err)), 'danger');
		});
	},

	handleScan: function() {
		var self = this;
		var mode = (this.scanBand && this.scanBand.value) || 'auto';
		var btn = E('em', {}, _('扫描中…（换频段要几秒）'));
		dom.content(this.scanBox, btn);

		return ctl([ 'scan', mode ]).then(function(data) {
			if (data.error) {
				dom.content(self.scanBox, E('em', {}, data.error));
				return;
			}

			var list = (data.results || []).slice().sort(function(a, b) {
				return num(b.signal, -100) - num(a.signal, -100);
			});

			if (!list.length) {
				dom.content(self.scanBox, E('em', {}, _('没有扫描到接入点')));
				return;
			}

			var rows = list.map(function(r) {
				return E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td' }, E('strong', {}, r.ssid)),
					E('td', { 'class': 'td' }, bandText(r.band)),
					E('td', { 'class': 'td' }, r.channel || '—'),
					E('td', { 'class': 'td' }, bar(r.signal)),
					E('td', { 'class': 'td' }, r.secure ? _('加密') : _('开放')),
					E('td', { 'class': 'td' }, E('button', {
						'class': 'cbi-button cbi-button-add',
						'click': ui.createHandlerFn(self, 'handleAddFromScan', r)
					}, _('加入')))
				]);
			});

			dom.content(self.scanBox, E('div', {}, [
				E('p', { 'class': 'cbi-value-description' },
					mode == 'auto'
						? _('只扫描上联射频所在的频段。想找别的频段，把上面的「扫描频段」换掉。')
						: _('本次扫描包含 %s。加入别的频段的接入点后，切换时会自动把上联移到对应射频。').format(
							mode == 'all' ? _('2.4G 和 5G') : (mode == '2g' ? '2.4 GHz' : '5 GHz'))),
				E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, _('SSID')),
					E('th', { 'class': 'th' }, _('频段')),
					E('th', { 'class': 'th' }, _('信道')),
					E('th', { 'class': 'th' }, _('信号')),
					E('th', { 'class': 'th' }, _('安全')),
					E('th', { 'class': 'th' }, _('操作'))
				])
			].concat(rows))
			]));
		}).catch(function(err) {
			dom.content(self.scanBox, E('em', {}, _('扫描失败：%s').format(err.message || err)));
		});
	},

	handleAddFromScan: function(r) {
		this.openEditor({
			ssid: r.ssid,
			enc: r.secure ? 'psk2' : 'none',
			band: r.band || 'auto',
			priority: 10,
			bssid: '',
			enabled: true
		});
	},

	handleLog: function() {
		var self = this;

		return ctl([ 'log', '60' ]).then(function(data) {
			var lines = (data.lines || []);
			dom.content(self.logBox, lines.length ? lines.join('\n') : _('暂无日志'));
		}).catch(function(err) {
			dom.content(self.logBox, _('读取失败：%s').format(err.message || err));
		});
	},

	handleSaveApply: null,
	handleReset: null
});
