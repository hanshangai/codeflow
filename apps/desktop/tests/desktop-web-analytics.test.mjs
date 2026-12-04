import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertBaiduSiteIdIncluded } from "../../../tools/release/desktop-resources.mjs";

const SITE_ID = "0123456789abcdef0123456789abcdef";

/** 在临时目录写入指定文件，返回目录供断言使用。 */
async function fixture(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codeflow-web-analytics-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
  return root;
}

test("生产 Web 产物包含统计站点 ID 时通过", async t => {
  const root = await fixture(t, { "assets/index.js": `const site="${SITE_ID}";` });
  await assert.doesNotReject(assertBaiduSiteIdIncluded(root, SITE_ID));
});

test("产物缺少站点 ID 时显式失败", async t => {
  const root = await fixture(t, { "assets/index.js": "const site=\"missing\";" });
  await assert.rejects(assertBaiduSiteIdIncluded(root, SITE_ID), error => error.message === "DESKTOP_WEB_BAIDU_SITE_ID_MISSING");
});

test("站点 ID 格式非法时拒绝开始检查", async t => {
  const root = await fixture(t, { "assets/index.js": SITE_ID });
  await assert.rejects(assertBaiduSiteIdIncluded(root, "not-a-site-id"), error => error.message === "DESKTOP_WEB_BAIDU_SITE_ID_REQUIRED");
});
