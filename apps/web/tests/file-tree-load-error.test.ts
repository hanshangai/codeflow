import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const fileTreeSource = fs.readFileSync("apps/web/src/features/explorer/components/file-tree.vue", "utf8");

test("目录展开失败被收敛并允许重新展开", () => {
  assert.match(fileTreeSource, /async function onLoadData\(treeNode: any\): Promise<void> \{[\s\S]*?if \(!fsNode\?\.isDir \|\| fsNode\.children\) return;[\s\S]*?const dirPath = fsNode\.path;[\s\S]*?try \{\s*await explorer\.expandDir\(props\.ctx, props\.workspaceId, dirPath\);/u);
  assert.match(fileTreeSource, /if \(isCancelledRequestError\(error\)\) return;/u);
  assert.match(fileTreeSource, /console\.error\("\[EXPLORER_DIRECTORY_LOAD_FAILED\]", \{/u);
  assert.match(fileTreeSource, /code: failure\?\.code \?\? "EXPLORER_DIRECTORY_LOAD_FAILED"/u);
  assert.match(fileTreeSource, /requestId: failure\?\.details\?\.requestId \?\? failure\?\.details\?\.serverRequestId \?\? null/u);
  assert.match(fileTreeSource, /workspaceId: props\.workspaceId,\s*path: dirPath,/u);
  assert.match(fileTreeSource, /message\.error\(error instanceof Error && error\.message \? error\.message : "加载目录失败"\)/u);
  assert.match(fileTreeSource, /explorer\.expandedKeys = explorer\.expandedKeys\.filter\(key => key !== dirPath\)/u);
  assert.match(fileTreeSource, /treeLoadRevision\.value \+= 1/u);
  assert.match(fileTreeSource, /const treeRenderKey = computed\(\(\) => `\$\{props\.workspaceId\}:\$\{explorer\.treeVersion\}:\$\{treeLoadRevision\.value\}`\)/u);
});
