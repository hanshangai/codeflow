import fs from "node:fs";
import path from "node:path";

const packageRoot = process.cwd();
const nestedNodeModules = path.join(packageRoot, "node_modules");

let removedMaps = 0;
if (fs.existsSync(nestedNodeModules)) walkAndPrune(nestedNodeModules);
if (removedMaps > 0) {
  console.log(`[codeflowai/client] postinstall pruned ${removedMaps} source map file(s)`);
}

/** 递归删除依赖包 source map，减小安装包体积；失败保持安装可用。 */
function walkAndPrune(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAndPrune(fullPath);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".map")) continue;
    try {
      fs.unlinkSync(fullPath);
      removedMaps += 1;
    } catch {
      // 安装包应保持可用，单个 map 清理失败不阻断安装。
    }
  }
}
