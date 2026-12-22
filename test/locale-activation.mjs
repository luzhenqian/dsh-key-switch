/**
 * 语言激活回归测试：和真实插件一样执行 client.js 的 apply()，验证多语言宿主上
 * 不再抛出 `locale "ja" / "ru" is already registered`，且界面词典与槽位完整就绪。
 *
 * 跑法：node test/locale-activation.mjs
 * 设置了 DSH_INSTALL_DIR 时，直接加载该安装内 `dsh-client-locale` 的真实
 * LocaleRuntime（和 dsh web 是同一份宿主实现）；未设置时用按同一契约模拟的替身。
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "lib/client.js"), "utf8");
const noop = () => {};

function loadClientModule(file) {
	let entry;
	const window = { __ModuleLoader__: { load(value) { entry = value; } } };
	new Function("window", readFileSync(file, "utf8"))(window);
	assert.equal(typeof entry?.factory, "function", `找不到模块 factory：${file}`);
	return entry;
}

function loadPlugin() {
	const entry = loadClientModule(join(root, "lib/client.js"));
	assert.equal(entry.id, "dsh-key-switch");
	const React = {
		createElement: () => null,
		useState: (initial) => [initial, noop],
		useEffect: noop,
		useReducer: (reducer, initial) => [initial, noop],
		Fragment: "Fragment",
	};
	return entry.factory((id) => {
		if (id === "react") return React;
		throw new Error(`unexpected require: ${id}`);
	});
}

/** 用同一安装里的真实 LocaleRuntime；无法定位宿主时返回 null。 */
function loadRealLocale() {
	const anchor = process.env.DSH_INSTALL_DIR;
	if (!anchor) return null;
	const manifest = join(anchor, "package.json");
	if (!existsSync(manifest) || JSON.parse(readFileSync(manifest, "utf8")).name !== "@deepseek-ai/dsh") return null;
	const requireFromDSH = createRequire(manifest);
	const clientFile = requireFromDSH.resolve("@deepseek-ai/dsh-client-locale/client");
	const entry = loadClientModule(clientFile);
	// 本测试只激活 LocaleRuntime，不渲染 React 组件；将它的 UI 依赖隔离掉。
	const module = entry.factory((id) => new Proxy({}, { get: () => () => null }));
	assert.equal(typeof module.LocaleRuntime, "function", "宿主未导出 LocaleRuntime");
	return {
		implementation: clientFile,
		create() {
			const effects = [];
			const ctx = { effect(run, label) { effects.push({ label, dispose: run() }); }, emit: noop };
			const locale = new module.LocaleRuntime(ctx);
			return {
				locale,
				dispose() { for (const { dispose } of effects.reverse()) dispose?.(); },
			};
		},
	};
}

/** 无宿主安装时，按 LocaleRuntime 的目录占用、大小写不敏感匹配与查词规则模拟。 */
function createLocaleStub() {
	const catalog = new Map();
	const dicts = new Map();
	const key = (value) => value.toLowerCase();
	let revision = 0;
	const snapshot = () => ({ active: "ja", locales: [...catalog.values()], revision });
	const publish = () => { revision += 1; };
	const register = (ns, idOrDicts, dict) => {
		const pairs = typeof idOrDicts === "string" ? [[idOrDicts, dict]] : Object.entries(idOrDicts);
		const local = dicts.get(ns) ?? new Map();
		for (const [id] of pairs) if (local.has(key(id))) throw new Error(`locale namespace "${ns}" already has locale "${id}"`);
		for (const [id, entries] of pairs) local.set(key(id), entries);
		dicts.set(ns, local);
		publish();
		return () => {
			for (const [id, entries] of pairs) if (local.get(key(id)) === entries) local.delete(key(id));
			publish();
		};
	};
	const addLanguage = (input) => {
		const k = key(input.id);
		if (catalog.has(k)) throw new Error(`locale "${input.id}" is already registered`);
		const fallback = catalog.get(key(input.fallback));
		if (!fallback) throw new Error(`locale fallback "${input.fallback}" is not registered`);
		const language = Object.freeze({ id: input.id, label: input.label, fallback: fallback.id });
		catalog.set(k, language);
		publish();
		return () => { if (catalog.get(k) === language) { catalog.delete(k); publish(); } };
	};
	const bind = (ns) => (name, params) => {
		const local = dicts.get(ns);
		let template = local?.get("ja")?.[name] ?? local?.get("en")?.[name] ?? name;
		if (params) template = template.replace(/\{(\w+)\}/g, (match, field) => field in params ? String(params[field]) : match);
		return template;
	};
	return {
		_getRaw: { catalog, dicts, register, addLanguage },
		getSnapshot: snapshot,
		register,
		addLanguage,
		bind,
		dict(localeId, ns = "dsh-key-switch") { return dicts.get(ns)?.get(key(localeId)); },
	};
}

/** 模拟 Cordis：按逆序执行 effect 注销，并记录注册到各槽位的条目。 */
function createContext(locale) {
	const effects = [];
	const slotRegistrations = [];
	let lastSlot;
	const ctx = {
		locale,
		effect(run, label) { effects.push({ label, dispose: run() }); },
		slots: {
			inject(name, register) {
				slotRegistrations.push({ name, active: true });
				const record = lastSlot = slotRegistrations[slotRegistrations.length - 1];
				const stop = register();
				return () => { record.active = false; stop?.(); };
			},
			register(options, component) {
				assert.equal(typeof component, "function", `槽位 ${options.name} 应获得组件函数`);
				assert.equal(options.name, lastSlot.name, "应在对应的 slots.inject 回调中注册槽位");
				lastSlot.options = options;
				return noop;
			},
		},
	};
	return {
		ctx,
		effects,
		slots: slotRegistrations,
		dispose() {
			for (const entry of slotRegistrations) entry.active = false;
			for (const { dispose } of effects.reverse()) dispose?.();
		},
	};
}

const HOST_BUILT_INS = [
	{ id: "zh", label: "中文", fallback: "en" },
	{ id: "en", label: "English" },
	{ id: "ja", label: "日本語", fallback: "en" },
	{ id: "es", label: "Español", fallback: "en" },
	{ id: "fr", label: "Français", fallback: "en" },
	{ id: "de", label: "Deutsch", fallback: "en" },
	{ id: "ru", label: "Русский", fallback: "en" },
	{ id: "pt", label: "Português", fallback: "en" },
];

/** 使用真实 LocaleRuntime 时，按宿主方式先启动语言目录，再切换语言查词。 */
async function setup(real, builtIns, preexisting = []) {
	if (!real) {
		const locale = createLocaleStub();
		const raw = locale._getRaw;
		for (const item of [...builtIns, ...preexisting]) {
			const fallback = raw.catalog.get(item.fallback);
			raw.catalog.set(item.id.toLowerCase(), Object.freeze({
				id: item.id, label: item.label, ...(fallback ? { fallback: fallback.id } : {}),
			}));
		}
		return { locale, disposeHost: noop };
	}
	const instance = real.create();
	for (const item of builtIns) {
		if (item.id === "zh" || item.id === "en") continue;
		instance.locale.addLanguage(item);
	}
	for (const item of preexisting) instance.locale.addLanguage(item);
	return { locale: instance.locale, disposeHost: instance.dispose };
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

function titles(locale) {
	const ids = ["zh", "en", "zh-Hant", "ja", "ko", "ru"];
	if (typeof locale.dict === "function") return Object.fromEntries(ids.map((id) => [id, locale.dict(id)?.title]));
	// 真实 LocaleRuntime 没有词典读取接口：切换活动语言后通过 bind() 间接观察。
	return Object.fromEntries(ids.map((id) => { locale.setLocale(id); return [id, locale.bind("dsh-key-switch")("title")]; }));
}

const expectedTitles = {
	zh: "API Key 管理", en: "API Key Manager", "zh-Hant": "API Key 管理",
	ja: "API キー管理", ko: "API 키 관리", ru: "Управление API-ключами",
};

for (const useReal of [true, false]) {
	const real = useReal ? loadRealLocale() : null;
	if (useReal && !real) {
		console.log("  - 未找到 DSH_INSTALL_DIR 指向的宿主，跳过真实 LocaleRuntime（严格替身仍会执行）");
		continue;
	}
	const label = useReal ? `真实 LocaleRuntime（${real.implementation}）` : "严格替身";
	console.log(`\n${label}`);

	await check("内置多语言占用 ja / ru 等 ID：激活全部槽位，只补缺失定义与词典", async () => {
		const host = await setup(real, HOST_BUILT_INS);
		const before = JSON.parse(JSON.stringify(host.locale.getSnapshot().locales));
		const app = createContext(host.locale);
		const plugin = loadPlugin();
		plugin.apply(app.ctx);

		assert.deepEqual(app.slots.map((item) => item.name), [
			"settings.section", "sidebar.footer.action", "shell.overlay", "shell.overlay",
		]);
		assert.ok(app.slots.every((item) => item.active));
		assert.deepEqual(app.slots.map((item) => [item.name, item.options.id, item.options.locale ?? null]), [
			["settings.section", "key-switch", "dsh-key-switch"],
			["sidebar.footer.action", "key-switch-entry", "dsh-key-switch"],
			["shell.overlay", "key-switch-toast", null],
			["shell.overlay", "key-switch-panel", "dsh-key-switch"],
		]);
		const after = JSON.parse(JSON.stringify(host.locale.getSnapshot().locales));
		assert.deepEqual(after.slice(0, before.length), before, "宿主原有语言的 ID、标签、回退定义和顺序都不应改变");
		const occupied = new Set(before.map((item) => item.id.toLowerCase()));
		const missing = [
			{ id: "zh-Hant", label: "繁體中文", fallback: "zh" },
			{ id: "ja", label: "日本語", fallback: "en" },
			{ id: "ko", label: "한국어", fallback: "en" },
			{ id: "ru", label: "Русский", fallback: "en" },
		].filter((item) => !occupied.has(item.id.toLowerCase()));
		assert.deepEqual(after.slice(before.length), missing, "只应补充目录里缺失的语言定义");
		// DSH 0.3.0-rc.4 内置 zh / en / ja / es / fr / de / ru / pt，因此只新增 zh-Hant 与 ko。
		if (useReal) assert.deepEqual(after.slice(before.length).map((item) => item.id), ["zh-Hant", "ko"]);
		assert.deepEqual(titles(host.locale), expectedTitles);
		// 真实宿主的 base + extra 词典；卸载后插件词典消失，宿主语言定义保留。
		const zhHantDict = host.locale.dict?.("zh-Hant");
		app.dispose();
		assert.ok(app.slots.every((item) => !item.active), "卸载后槽位应全部停用");
		if (useReal) {
			host.locale.setLocale("ja");
			assert.equal(host.locale.bind("dsh-key-switch")("title"), "title", "卸载后本插件词典应被清除");
		} else {
			assert.equal(host.locale.dict("zh-Hant"), undefined);
			assert.equal(host.locale.dict("en"), undefined);
			assert.ok(zhHantDict);
		}
		for (const item of before) {
			const current = host.locale.getSnapshot().locales.find((entry) => entry.id === item.id);
			assert.deepEqual(current, item, `卸载不应移除或改写宿主语言 ${item.id}`);
		}
		assert.ok(!host.locale.getSnapshot().locales.some((item) => item.id === "zh-Hant"), "卸载应移除本插件新增的 zh-Hant");
		host.disposeHost();
	});

	await check("仅基础 zh / en 的旧宿主：补充 zh-Hant / ja / ko / ru 定义与词典", async () => {
		const host = await setup(real, HOST_BUILT_INS.slice(0, 2));
		const app = createContext(host.locale);
		loadPlugin().apply(app.ctx);
		assert.deepEqual(host.locale.getSnapshot().locales.map((item) => item.id), ["zh", "en", "zh-Hant", "ja", "ko", "ru"]);
		if (useReal) assert.equal(host.locale.getSnapshot().locales.find((item) => item.id === "zh-Hant").fallback, "zh");
		assert.deepEqual(titles(host.locale), expectedTitles);
		app.dispose();
		assert.deepEqual(host.locale.getSnapshot().locales.map((item) => item.id), ["zh", "en"]);
		host.disposeHost();
	});

	await check("宿主已经内置 zh-Hant：不再新增，也不覆盖宿主定义", async () => {
		const host = await setup(real, HOST_BUILT_INS, [{ id: "zh-Hant", label: "繁體中文（宿主）", fallback: "en" }]);
		const before = JSON.parse(JSON.stringify(host.locale.getSnapshot().locales));
		const app = createContext(host.locale);
		loadPlugin().apply(app.ctx);
		const during = JSON.parse(JSON.stringify(host.locale.getSnapshot().locales));
		assert.deepEqual(during.slice(0, before.length), before, "其他包提供的 zh-Hant 定义不能被覆盖");
		const occupied = new Set(before.map((item) => item.id.toLowerCase()));
		assert.deepEqual(during.slice(before.length), occupied.has("ko") ? [] : [{ id: "ko", label: "한국어", fallback: "en" }]);
		assert.deepEqual(titles(host.locale), expectedTitles);
		app.dispose();
		assert.deepEqual(JSON.parse(JSON.stringify(host.locale.getSnapshot().locales)), before);
		assert.equal(host.locale.getSnapshot().locales.find((item) => item.id === "zh-Hant").fallback, "en", "应保留其他包定义的回退链");
		host.disposeHost();
	});

	await check("大小写不同的 ID 或未内置的旧子集：复用实际大小写，按目录补缺", async () => {
		const host = await setup(real, [
			{ id: "zh", label: "中文", fallback: "en" },
			{ id: "en", label: "English" },
			{ id: "JA", label: "日本語", fallback: "en" },
			{ id: "ru", label: "Русский", fallback: "en" },
		], [{ id: "zh-hant", label: "繁體中文", fallback: "en" }, { id: "KO", label: "한국어", fallback: "en" }]);
		const before = JSON.parse(JSON.stringify(host.locale.getSnapshot().locales));
		const app = createContext(host.locale);
		loadPlugin().apply(app.ctx);
		assert.deepEqual(host.locale.getSnapshot().locales, before);
		assert.deepEqual(titles(host.locale), expectedTitles);
		app.dispose();
		host.disposeHost();
	});
}

console.log("\n兼容旧宿主（没有 getSnapshot）：仍按原方式注册可选语言定义");
await check("只提供 register / addLanguage / bind 的旧 locale 服务", async () => {
	const dictionaries = new Map();
	const added = [];
	const legacy = {
		register(ns, value, dict) {
			for (const [id, entries] of typeof value === "string" ? [[value, dict]] : Object.entries(value)) dictionaries.set(id, entries);
		},
		addLanguage(input) { added.push(input.id); return noop; },
		bind() { return (key) => key; },
	};
	const app = createContext(legacy);
	loadPlugin().apply(app.ctx);
	assert.deepEqual(added, ["zh-Hant", "ja", "ko", "ru"]);
	assert.deepEqual([...dictionaries.keys()], ["zh", "en", "zh-Hant", "ja", "ko", "ru"]);
	assert.equal(app.slots.length, 4);
});

console.log(`\n${passed} 项通过${problems.length ? `，${problems.length} 项失败` : ""}`);
if (problems.length) process.exit(1);
