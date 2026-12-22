/**
 * 「管理密钥…」导航回归测试：不依赖浏览器，用最小 DOM 替身验证两代设置入口。
 *
 * 跑法：node test/settings-navigation.mjs
 * DSH 0.3 的入口是「账号菜单 → 设置 → API Key 管理」；旧宿主是带 aria-label
 * 的「设置」按钮。另验证过期的余额弹层不会被误当成设置窗口、标题按语言定位。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const start = source.indexOf("\t\tlet settingsNavToken = 0;");
const end = source.indexOf("\t\tlet pollTimer = null;", start);
if (start < 0 || end < 0) throw new Error("找不到设置导航实现");
const navigatorFactory = new Function("document", "setTimeout", "console", "store", "emit", "t",
	source.slice(start, end) + "\n\t\treturn { navigateToKeySettings, openSettings, cancel() { settingsNavToken += 1; } };");
function makeNavigator(document, schedule, logger = { info() {}, warn() {} }, { store = {}, emit = () => {}, t = (key) => key } = {}) {
	return navigatorFactory(document, schedule, logger, store, emit, t);
}
assert.match(source, /onClick: \(\) => openSettings\(ctx\)\s*\}\s*,\s*t\("manage"\)\)/);
assert.match(source, /h\(KeyPanel, \{ ctx \}\)/);
assert.match(source, /ctx\.effect\(\(\) => \(\) => \{ settingsNavToken \+= 1; \}/);

class FakeElement {
	constructor(tag, attrs = {}, ...children) {
		this.tagName = tag.toUpperCase();
		this.attrs = {};
		this.children = [];
		this.text = "";
		this.parent = null;
		for (const [name, value] of Object.entries(attrs)) {
			if (name === "onClick") this.onClick = value;
			else if (value !== undefined) this.attrs[name] = String(value);
		}
		for (const child of children) {
			if (typeof child === "string") this.text += child;
			else if (child) {
				child.parent = this;
				this.children.push(child);
			}
		}
	}
	append(...nodes) {
		for (const node of nodes) {
			if (typeof node === "string") this.text += node;
			else if (node) {
				node.parent = this;
				this.children.push(node);
			}
		}
	}
	remove() {
		if (!this.parent) return;
		this.parent.children = this.parent.children.filter((child) => child !== this);
		this.parent = null;
	}
	get textContent() {
		return this.text + this.children.map((child) => child.textContent).join("");
	}
	get classList() {
		const classes = new Set((this.attrs.class || "").split(/\s+/).filter(Boolean));
		return { contains: (name) => classes.has(name) };
	}
	getAttribute(name) {
		return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
	}
	querySelectorAll(selector) {
		const found = [];
		const matches = (node) => {
			if (selector === "*") return true;
			if (selector === "button") return node.tagName === "BUTTON";
			const role = /^\[role="([^"]+)"\]$/.exec(selector);
			return Boolean(role) && node.attrs.role === role[1];
		};
		const visit = (node) => {
			for (const child of node.children) {
				if (matches(child)) found.push(child);
				visit(child);
			}
		};
		visit(this);
		return found;
	}
	click() {
		if (this.onClick) this.onClick({ currentTarget: this });
	}
}

class FakeDocument {
	constructor() {
		this.body = new FakeElement("body");
	}
	querySelectorAll(selector) {
		return this.body.querySelectorAll(selector);
	}
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const el = (tag, attrs, ...children) => new FakeElement(tag, attrs, ...children);

function ctxFor(translations) {
	return {
		locale: {
			bind(ns) {
				return (key) => translations[ns]?.[key] ?? key;
			},
		},
	};
}

/** 模拟 DSH 0.3：账号菜单异步挂载，选“设置”后设置弹窗再异步挂载。 */
function createAccountMenu({ title, menuLabel, settingsLabel, withShortcut = true }) {
	const doc = new FakeDocument();
	const clicks = { account: 0, menu: 0, section: 0, stale: 0 };
	// 余额弹层还在 React 提交前的旧节点，且碰巧有同名按钮；导航必须忽略它。
	doc.body.append(el("div", { role: "dialog", class: "ksw-pop" },
		el("button", { onClick: () => { clicks.stale += 1; } }, title)));

	const trigger = el("button", {
		"aria-label": menuLabel,
		onClick() {
			clicks.account += 1;
			setTimeout(() => {
				let item;
				item = el("button", {
					role: "menuitem",
					onClick() {
						clicks.menu += 1;
						item.remove();
						setTimeout(() => {
							doc.body.append(el("div", { role: "dialog" },
								el("button", {}, "General"),
								el("button", { onClick: () => { clicks.section += 1; } }, el("span", {}, title))));
						}, 12);
					},
				}, el("span", {}, settingsLabel),
				withShortcut ? el("span", { "aria-hidden": "true" }, "Ctrl+Alt+,") : "");
				doc.body.append(item);
			}, 8);
		},
	}, el("span", {}, menuLabel));
	doc.body.append(trigger);
	return { doc, clicks };
}

function createLegacyHost({ title, triggerLabel }) {
	const doc = new FakeDocument();
	const clicks = { direct: 0, section: 0, stale: 0 };
	doc.body.append(el("div", { role: "dialog", class: "ksw-pop" },
		el("button", { onClick: () => { clicks.stale += 1; } }, title)));
	doc.body.append(el("button", {
		"aria-label": triggerLabel,
		onClick() {
			clicks.direct += 1;
			setTimeout(() => {
				doc.body.append(el("div", { role: "dialog" },
					el("button", { onClick: () => { clicks.section += 1; } }, title)));
			}, 12);
		},
	}, triggerLabel));
	return { doc, clicks };
}

const problems = [];
let passed = 0;
async function check(name, run) {
	try {
		await run();
		passed += 1;
		console.log(`  [PASS] ${name}`);
	} catch (error) {
		problems.push({ name, error });
		console.error(`  [FAIL] ${name}\n    ${error.stack?.split("\n").slice(0, 4).join("\n    ")}`);
	}
}

const accountCases = [
	{
		title: "API Key 管理",
		menuLabel: "账号菜单",
		settingsLabel: "设置",
		translations: { "settings.account": { menu: "账号菜单", settings: "设置" } },
	},
	{
		title: "API Key Manager",
		menuLabel: "Account menu",
		settingsLabel: "Settings",
		translations: { "settings.account": { menu: "Account menu", settings: "Settings" } },
	},
	{
		title: "Управление API-ключами",
		menuLabel: "Меню аккаунта",
		settingsLabel: "Настройки",
		translations: { "settings.account": { menu: "Меню аккаунта", settings: "Настройки" } },
	},
	{
		title: "API キー管理",
		menuLabel: "アカウントメニュー",
		settingsLabel: "設定",
		translations: { "settings.account": { menu: "アカウントメニュー", settings: "設定" } },
	},
];

for (const item of accountCases) {
	await check(`${item.title}：新版账号菜单 → 设置 → 本插件分区`, async () => {
		const { doc, clicks } = createAccountMenu(item);
		const nav = makeNavigator(doc, setTimeout);
		await nav.navigateToKeySettings(ctxFor(item.translations), item.title);
		await delay(10);
		assert.deepEqual(clicks, { account: 1, menu: 1, section: 1, stale: 0 });
	});
}

await check("旧版宿主：直接点击带本地化 aria-label 的设置按钮", async () => {
	const title = "API Key 管理";
	const { doc, clicks } = createLegacyHost({ title, triggerLabel: "设置" });
	const nav = makeNavigator(doc, setTimeout);
	await nav.navigateToKeySettings(ctxFor({ settings: { trigger: "设置" } }), title);
	await delay(10);
	assert.deepEqual(clicks, { direct: 1, section: 1, stale: 0 });
});

await check("更老的宿主：没有 settings 命名空间时仍按中文 aria-label 打开", async () => {
	const title = "API Key 管理";
	const { doc, clicks } = createLegacyHost({ title, triggerLabel: "设置" });
	const nav = makeNavigator(doc, setTimeout);
	await nav.navigateToKeySettings(ctxFor({}), title);
	await delay(10);
	assert.deepEqual(clicks, { direct: 1, section: 1, stale: 0 });
});

await check("账号菜单找不到时不抛错，也不会点余额弹层里的同名按钮", async () => {
	const doc = new FakeDocument();
	let stale = 0;
	const title = "API Key 管理";
	doc.body.append(el("div", { role: "dialog", class: "ksw-pop" },
		el("button", { onClick: () => { stale += 1; } }, title)));
	const warnings = [];
	const nav = makeNavigator(doc, setTimeout, { info() {}, warn: (...args) => warnings.push(args) });
	await nav.navigateToKeySettings(ctxFor({ "settings.account": { menu: "账号菜单", settings: "设置" } }), title);
	await delay(10);
	assert.equal(stale, 0);
	assert.match(String(warnings[0]?.[0]), /Settings trigger not found/);
});

await check("按钮实际调用链：openSettings(ctx) 不再引用未定义的 ctx 并完成导航", async () => {
	const item = accountCases[0];
	const { doc, clicks } = createAccountMenu(item);
	const store = { open: true };
	let emitted = 0;
	const warnings = [];
	const nav = makeNavigator(doc, setTimeout, { info() {}, warn: (...args) => warnings.push(args) }, {
		store,
		emit: () => { emitted += 1; },
		t: (key) => key === "title" ? item.title : key,
	});
	nav.openSettings(ctxFor(item.translations));
	await delay(250);
	assert.deepEqual(clicks, { account: 1, menu: 1, section: 1, stale: 0 });
	assert.equal(store.open, false);
	assert.equal(emitted, 1);
	assert.deepEqual(warnings, []);
});

await check("取消导航后，稍后才出现的菜单项 / 分区不会被旧点击触发", async () => {
	const doc = new FakeDocument();
	let clicks = 0;
	let item;
	doc.body.append(el("button", { "aria-label": "账号菜单", onClick() {
		setTimeout(() => {
			item = el("button", { role: "menuitem", onClick() { clicks += 1; } }, el("span", {}, "设置"));
			doc.body.append(item);
		}, 80);
	} }, "账号菜单"));
	const nav = makeNavigator(doc, setTimeout);
	const pending = nav.navigateToKeySettings(ctxFor({ "settings.account": { menu: "账号菜单", settings: "设置" } }), "API Key 管理");
	await delay(20);
	nav.cancel();
	await pending;
	await delay(120);
	assert.equal(clicks, 0);
	assert.ok(item, "菜单项确实在取消后才挂载，确认不是因未出现而通过");
});

console.log(`\n${passed} 项通过${problems.length ? `，${problems.length} 项失败` : ""}`);
if (problems.length) process.exit(1);
