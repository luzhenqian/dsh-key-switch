/**
 * 宿主插件生命周期回归测试：在真实 Cordis 上启用 → 停用 → 重新启用，确认
 * HTTP 路由随插件卸载，不会在重新启用时触发 webserver duplicate route。
 *
 * 跑法：node test/host-lifecycle.mjs（通过 DSH_INSTALL_DIR 加载已安装的 Cordis）
 * 可用 DSH_CORDIS_ENTRY 指定另一份 Cordis 入口，用于旧宿主兼容验证。
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = await import(pathToFileURL(join(root, "lib/index.js")).href);
assert.equal(typeof plugin.apply, "function");
// Cordis 会把普通 function 插件按构造器调用，并丢弃返回的清理函数。
assert.equal(plugin.apply.prototype, undefined, "apply 必须不可 new，才能收集它返回的路由清理函数");

let Context;
let cordisEntry = process.env.DSH_CORDIS_ENTRY;
if (!cordisEntry) {
	const anchor = process.env.DSH_INSTALL_DIR;
	if (anchor && existsSync(join(anchor, "package.json"))) {
		const manifest = JSON.parse(readFileSync(join(anchor, "package.json"), "utf8"));
		if (manifest.name === "@deepseek-ai/dsh") {
			const req = createRequire(join(anchor, "package.json"));
			cordisEntry = req.resolve("@deepseek-ai/cordis");
		}
	}
}
if (cordisEntry && existsSync(cordisEntry)) ({ Context } = await import(pathToFileURL(cordisEntry).href));

if (!Context) {
	console.log("未找到 DSH_INSTALL_DIR 指向的 Cordis，只完成了非构造器检查");
	process.exit(0);
}

const ctx = new Context();
const routes = new Map();
ctx.provide("webServer", {
	register(route) {
		if (routes.has(route.path)) throw new Error(`webserver: duplicate route "${route.path}"`);
		routes.set(route.path, route);
		return () => { if (routes.get(route.path) === route) routes.delete(route.path); };
	},
});

const EXPECTED = [
	"/plugins/dsh-key-switch/state",
	"/plugins/dsh-key-switch/balances",
	"/plugins/dsh-key-switch/policy",
	"/plugins/dsh-key-switch/attribution",
	"/plugins/dsh-key-switch/prices",
	"/plugins/dsh-key-switch/history",
	"/plugins/dsh-key-switch/add",
	"/plugins/dsh-key-switch/activate",
	"/plugins/dsh-key-switch/remove",
	"/plugins/dsh-key-switch/note",
	"/plugins/dsh-key-switch/reveal",
];

const first = ctx.plugin(plugin);
await first;
assert.deepEqual([...routes.keys()].sort(), [...EXPECTED].sort());
await first.dispose();
assert.equal(routes.size, 0, "停用插件后必须注销全部路由");

const second = ctx.plugin(plugin);
await second;
assert.deepEqual([...routes.keys()].sort(), [...EXPECTED].sort(), "重新启用不应因重复路由失败");
await second.dispose();
assert.equal(routes.size, 0);
await ctx.fiber.dispose();

console.log(`✓ 宿主生命周期自测通过（${EXPECTED.length} 条路由，停用后可重新启用）`);
