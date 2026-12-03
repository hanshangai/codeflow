/**
 * 安全写入剪贴板（兼容非 HTTPS 上下文）。
 * 优先使用 Clipboard API，不可用时回退到 execCommand("copy")。
 */
export async function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }

  // fallback: execCommand
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    const ok = document.execCommand("copy");
    if (!ok) throw new Error("复制失败");
  } finally {
    document.body.removeChild(textarea);
  }
}

/** 把 data URL 解析为图片 Blob；兼容 charset 等参数，只接受图片类型。 */
function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^,]*),(.*)$/su.exec(dataUrl);
  if (!match) throw new Error("图片地址无效");
  const metadata = String(match[1] ?? "");
  const mime = metadata.split(";")[0]?.trim() || "image/png";
  if (!mime.startsWith("image/")) throw new Error("当前地址不是图片");
  const binary = /;base64(?:;|$)/iu.test(metadata) ? atob(match[2] ?? "") : decodeURIComponent(match[2] ?? "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** 读取图片源为 Blob；data URL 直接解析，http(s) 走真实请求。 */
export async function loadImageBlob(src: string): Promise<Blob> {
  const source = String(src ?? "").trim();
  if (!source) throw new Error("图片地址为空");
  if (source.startsWith("data:image/")) return dataUrlToBlob(source);
  if (!/^https?:\/\//u.test(source)) throw new Error("不支持的图片地址");
  const response = await fetch(source);
  if (!response.ok) throw new Error(`读取图片失败：HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) throw new Error("当前地址不是图片");
  return blob;
}

/** 复制图片到剪贴板；不支持的环境显式失败。 */
export async function copyImageToClipboard(src: string): Promise<void> {
  const blob = await loadImageBlob(src);
  if (!navigator.clipboard || !window.isSecureContext) {
    throw new Error("当前环境不支持复制图片，请使用桌面版或 HTTPS 访问");
  }
  if (typeof ClipboardItem === "undefined") throw new Error("当前浏览器不支持复制图片");
  await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
}
